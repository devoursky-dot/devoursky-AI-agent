import os
import secrets
import shutil
import re
import sys
import json
import base64
import asyncio
import importlib.util
import urllib.request
import subprocess
import threading
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
# Keep an existing v2.61 vault in place. Fresh portable copies keep it under bridge/.
_BRIDGE_HOME = Path(__file__).resolve().parent
_STORAGE_CFG_PATH = _BRIDGE_HOME / "storage_config.json"
def _read_storage_cfg():
    try:
        if _STORAGE_CFG_PATH.is_file():
            return json.loads(_STORAGE_CFG_PATH.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}
import memory_engine
from school_ai_link import MAX_FILE, PREFIX as SCHOOL_AI_PREFIX, SchoolAiLink

SCHOOL_AI = SchoolAiLink()

import env_config
VERSION = "3.1.0"
HOST = env_config.HOST
PORT = env_config.BRIDGE_PORT
from auth_store import load_or_create_token
try:
    AUTH_TOKEN = load_or_create_token()
except (OSError, RuntimeError):
    AUTH_TOKEN = None
    print("Windows authentication unavailable; local PC control is disabled. School AI is available.", flush=True)

BRIDGE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = BRIDGE_DIR.parent
PROJECT_MANUAL_MIRROR = PROJECT_DIR / "AGENT_MANUAL.md"

_st_cfg = _read_storage_cfg()
_cfg_ws = str(_st_cfg.get("workspaceDir") or "").strip()
DEFAULT_WORKSPACE = Path(_cfg_ws) if _cfg_ws else (Path(r"E:\AI_Work") if Path("E:/").exists() else (PROJECT_DIR / "workspace"))
WORKSPACE_ROOT = Path(os.environ.get("GNFLHS_WORKSPACE", DEFAULT_WORKSPACE)).resolve()
SCREENSHOT_DIR = WORKSPACE_ROOT / "screenshots"
MULTIMODAL_DIR = Path(r"E:\AI_Multimodal_Cache") if os.path.exists(r"E:\\") else (Path(r"D:\AI_Multimodal_Cache") if os.path.exists(r"D:\\") else (WORKSPACE_ROOT / "multimodal_cache"))
MODEL_CACHE_DIR = Path(r"E:\AI_Models") if os.path.exists(r"E:\\") else (WORKSPACE_ROOT / "ai_models")
TTS_DIR = MULTIMODAL_DIR / "TTS_Audio"
AIDER_EXE = r"C:\work\Ai_Agent\venv_aider\Scripts\aider.exe"
ACTIVITY_LOCK = threading.Lock()
ACTIVITY_SEQ = 0
ACTIVITY_LOG = deque(maxlen=150)


def log_activity(source: str, message: str, state: str = "info"):
    global ACTIVITY_SEQ
    with ACTIVITY_LOCK:
        ACTIVITY_SEQ += 1
        ACTIVITY_LOG.append({
            "seq": ACTIVITY_SEQ,
            "time": time.strftime("%H:%M:%S"),
            "source": source,
            "state": state,
            "message": str(message)[:300]
        })
    print(f"[{source}] {message}", flush=True)


OLLAMA_EXE = Path(os.environ.get("LOCALAPPDATA", "")) / r"Programs\Ollama\ollama.exe"

os.environ.setdefault("HF_HOME", str(MODEL_CACHE_DIR / "huggingface"))
os.environ.setdefault("OLLAMA_MODELS", str(MODEL_CACHE_DIR / "ollama"))

if AUTH_TOKEN:
    for d in [WORKSPACE_ROOT, SCREENSHOT_DIR, MULTIMODAL_DIR, MODEL_CACHE_DIR, TTS_DIR]:
        d.mkdir(parents=True, exist_ok=True)

_WHISPER_MODELS = {}
ASYNC_ACTIONS = frozenset({
    "aider", "audio_transcribe", "powershell", "vision_analyze", "extract_keyframes",
    "pdf_to_images", "tts_speak", "save_chat_turn", "save_chat_batch", "save_knowledge",
    "recall_memory", "run_plugin",
})
TASKS = {}
TASK_LOCK = threading.Lock()
TASK_EXECUTOR = ThreadPoolExecutor(max_workers=2, thread_name_prefix="bridge-task")


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def get_whisper_model(size: str = "large-v3-turbo"):
    if size not in _WHISPER_MODELS:
        from faster_whisper import WhisperModel
        _WHISPER_MODELS[size] = WhisperModel(
            size,
            device="cpu",
            compute_type="int8",
            download_root=str(MODEL_CACHE_DIR / "huggingface")
        )
    return _WHISPER_MODELS[size]


def ensure_ollama():
    if OLLAMA_EXE.exists():
        env = os.environ.copy()
        env["OLLAMA_MODELS"] = str(MODEL_CACHE_DIR / "ollama")
        try:
            subprocess.Popen(
                [str(OLLAMA_EXE), "serve"],
                env=env,
                creationflags=0x08000000,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL
            )
        except Exception:
            pass


def get_ollama_status() -> dict:
    try:
        req = urllib.request.Request(f"{env_config.OLLAMA_API_BASE}/api/tags", method="GET")
        with urllib.request.urlopen(req, timeout=2) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
        return {"running": True, "models": models}
    except Exception:
        return {"running": False, "models": []}


def get_system_status() -> dict:
    ollama = get_ollama_status()
    project_files = []
    if PROJECT_DIR.exists():
        for p in sorted(PROJECT_DIR.rglob("*")):
            if p.is_file() and "__pycache__" not in p.parts and ".git" not in p.parts and ".firebase" not in p.parts and not p.name.endswith((".pyc", ".bak")):
                try:
                    st = p.stat()
                    project_files.append({
                        "relPath": str(p.relative_to(PROJECT_DIR)).replace("\\", "/"),
                        "size": st.st_size,
                        "mtime": datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M:%S")
                    })
                except Exception:
                    pass

    return {
        "ok": True,
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "bridgeVersion": VERSION,
        "port": PORT,
        "projectDir": str(PROJECT_DIR),
        "workspaceRoot": str(WORKSPACE_ROOT),
        "multimodalDir": str(MULTIMODAL_DIR),
        "modelCacheDir": str(MODEL_CACHE_DIR),
        "memoryVault": str(memory_engine.VAULT_ROOT),
        "ollamaRunning": ollama["running"],
        "ollamaModels": ollama["models"],
        "aiderExe": AIDER_EXE,
        "aiderAvailable": Path(AIDER_EXE).exists(),
        "whisperInstalled": importlib.util.find_spec("faster_whisper") is not None,
        "edgeTtsInstalled": importlib.util.find_spec("edge_tts") is not None,
        "memoryStats": memory_engine.get_memory_stats(),
        "projectFiles": project_files
    }


def _tolerant_json_loads(raw_text: str):
    try:
        return json.loads(raw_text)
    except json.JSONDecodeError:
        s = raw_text.strip()
        s = re.sub(r'^```[a-zA-Z]*\s*', '', s)
        s = re.sub(r'\s*```$', '', s)
        out, in_str, esc = [], False, False
        bs = chr(92)
        for ch in s:
            if in_str:
                if esc:
                    if ch not in (chr(34) + chr(92) + "/bfnrtu"): out.append(bs)
                    out.append(ch); esc = False
                elif ch == bs:
                    out.append(ch); esc = True
                elif ch == '"':
                    out.append(ch); in_str = False
                elif ch == '\n':
                    out.append(bs + 'n')
                elif ch == '\r':
                    out.append(bs + 'r')
                elif ch == '\t':
                    out.append(bs + 't')
                else:
                    out.append(ch)
            else:
                if ch == '"':
                    in_str = True
                out.append(ch)
        repaired = re.sub(r',(\s*[}\]])', r'\1', ''.join(out))
        return json.loads(repaired)

def resolve_safe_path(user_path: str) -> Path:
    p = Path(user_path)
    target = p.resolve() if p.is_absolute() else (WORKSPACE_ROOT / p).resolve()
    allowed_roots = [WORKSPACE_ROOT, MULTIMODAL_DIR, MODEL_CACHE_DIR, memory_engine.VAULT_ROOT, PROJECT_DIR]
    for extra in [
        r"D:\\", r"E:\\", r"C:\Work", r"C:\work", r"C:\Python", r"C:\react-projects",
        os.path.expanduser("~\\GNFLHS_Workspace"),
        os.path.expanduser("~\\Desktop"),
        os.path.expanduser("~\\Downloads")
    ]:
        if os.path.exists(extra):
            allowed_roots.append(Path(extra).resolve())
    if not any(target == root or root in target.parents for root in allowed_roots):
        raise PermissionError(f"허용되지 않은 경로 접근 차단됨: {target}")
    return target


def run_ps_encoded(command: str, cwd: Path, timeout: int = 120) -> dict:
    wrapped = (
        "$ProgressPreference = 'SilentlyContinue'; "
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "$OutputEncoding = [System.Text.Encoding]::UTF8; "
        f"$env:HF_HOME='{MODEL_CACHE_DIR / 'huggingface'}'; "
        f"$env:OLLAMA_MODELS='{MODEL_CACHE_DIR / 'ollama'}'; "
        "$env:OLLAMA_CONTEXT_LENGTH='8192'; "
        "$env:OLLAMA_API_BASE='http://127.0.0.1:11434'; "
        + command
    )
    encoded = base64.b64encode(wrapped.encode("utf-16le")).decode("ascii")
    eff_timeout = min(max(int(timeout), 1), 300)
    label = " ".join(str(command).strip().split())[:60]
    stop_hb = threading.Event()
    started_at = time.monotonic()

    def _heartbeat():
        while not stop_hb.wait(10.0):
            elapsed = int(time.monotonic() - started_at)
            log_activity("PowerShell", f"실행 중 ({elapsed}s 경과): {label}", "running")

    hb_thread = threading.Thread(target=_heartbeat, name="ps-heartbeat", daemon=True)
    hb_thread.start()
    try:
        proc = subprocess.Popen(
            ["powershell", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            cwd=str(cwd),
            creationflags=0x08000000 if os.name == 'nt' else 0
        )
        try:
            out, err = proc.communicate(timeout=eff_timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
            raise
        return {
            "ok": proc.returncode == 0,
            "exitCode": proc.returncode,
            "stdout": (out or "")[-15000:],
            "stderr": (err or "")[-15000:]
        }
    finally:
        stop_hb.set()
        hb_thread.join(timeout=0.5)


def run_aider_safe(payload: dict) -> dict:
    ensure_ollama()
    exe = AIDER_EXE if Path(AIDER_EXE).exists() else "aider"
    msg = str(payload.get("message", "")).strip()
    if not msg:
        return {"ok": False, "error": "message is required"}
    model = str(payload.get("model", "ollama_chat/qwen2.5-coder:7b"))
    test_cmd = str(payload.get("test_cmd", "")).strip()
    cwd = resolve_safe_path(payload["cwd"]) if payload.get("cwd") else WORKSPACE_ROOT
    cwd.mkdir(parents=True, exist_ok=True)

    cmd_args = [
        exe,
        "--model", model,
        "--yes",
        "--no-git",
        "--no-pretty",
        "--no-analytics",
        "--no-show-release-notes",
    ]
    if test_cmd:
        cmd_args.extend(["--auto-test", "--test-cmd", test_cmd])
    cmd_args.extend(["--message", msg])
    for f in (payload.get("files") or []):
        cmd_args.append(str(f))

    env = os.environ.copy()
    env["HF_HOME"] = str(MODEL_CACHE_DIR / "huggingface")
    env["OLLAMA_MODELS"] = str(MODEL_CACHE_DIR / "ollama")
    env["OLLAMA_CONTEXT_LENGTH"] = "8192"
    env["OLLAMA_API_BASE"] = "http://127.0.0.1:11434"
    env["PYTHONIOENCODING"] = "utf-8"

    timeout = min(max(int(payload.get("timeout", 240)), 5), 600)
    proc = subprocess.run(
        cmd_args,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=0x08000000 if os.name == "nt" else 0
    )
    return {
        "ok": proc.returncode == 0,
        "exitCode": proc.returncode,
        "stdout": proc.stdout[-15000:],
        "stderr": proc.stderr[-15000:]
    }


def analyze_image_ollama(image_path: Path, prompt: str, model: str = "qwen2.5vl:3b") -> dict:
    log_activity("LocalAI", f"{model} 이미지 분석 시작 ({image_path.name})", "running")
    ensure_ollama()
    img_b64 = base64.b64encode(image_path.read_bytes()).decode("ascii")
    last_err = "Unknown error"
    for candidate in list(dict.fromkeys([m for m in (model, "qwen2.5vl:3b", "moondream") if m])):
        try:
            req_body = json.dumps({
                "model": candidate,
                "prompt": prompt,
                "images": [img_b64],
                "stream": False
            }).encode("utf-8")
            req = urllib.request.Request(
                f"{env_config.OLLAMA_API_BASE}/api/generate",
                data=req_body,
                headers={"Content-Type": "application/json"},
                method="POST"
            )
            with urllib.request.urlopen(req, timeout=120) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            return {
                "ok": True,
                "model": data.get("model", candidate),
                "path": str(image_path),
                "description": data.get("response", "").strip()
            }
        except Exception as e:
            last_err = str(e)
    return {"ok": False, "error": f"Vision model failed: {last_err}"}


async def _run_edge_tts(text: str, out_path: Path, voice: str = "ko-KR-SunHiNeural"):
    import edge_tts
    communicate = edge_tts.Communicate(text, voice)
    await communicate.save(str(out_path))


class BridgeHandler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, data: dict):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        # Only trusted extension pages can use browser CORS; no wildcards.
        origin = self.headers.get("Origin", "")
        if re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token, X-Agent-Token, X-Filename")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/bridge-status":
            if not self._allowed_origin():
                self._send_json(403, {"ok": False, "error": "Origin blocked"})
                return
            self._send_json(200, {"ok": True, "service": "gnflhs-local-bridge", "version": VERSION,
                                  "mode": "full" if AUTH_TOKEN else "school_ai_only"})
            return
        if self.path.startswith(SCHOOL_AI_PREFIX + "/"):
            self._forward_school_ai("GET")
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return
        if self.path.startswith("/activity-log"):
            since = 0
            if "since=" in self.path:
                try:
                    since = int(self.path.split("since=", 1)[1].split("&", 1)[0])
                except Exception:
                    since = 0
            with ACTIVITY_LOCK:
                items = [it for it in ACTIVITY_LOG if it["seq"] > since]
                seq = ACTIVITY_SEQ
            self._send_json(200, {"ok": True, "seq": seq, "items": items})
        elif self.path.rstrip("/") == "/health":
            self._send_json(200, {
                "ok": True,
                "version": VERSION,
                "cwd": str(WORKSPACE_ROOT),
                "projectDir": str(PROJECT_DIR),
                "multimodalDir": str(MULTIMODAL_DIR),
                "modelCacheDir": str(MODEL_CACHE_DIR),
                "memoryVault": str(memory_engine.VAULT_ROOT),
                "manualPath": str(memory_engine.MANUAL_PATH),
                "multimodal": ["qwen2.5vl:3b", "faster-whisper-large-v3-turbo", "edge-tts", "memory-rag", "system-manual"]
            })
        else:
            self._send_json(404, {"ok": False, "error": "Not found"})

    def _allowed_origin(self):
        origin = self.headers.get("Origin", "")
        return not origin or bool(re.fullmatch(r"chrome-extension://[a-p]{32}", origin))

    def _authorized(self):
        if not AUTH_TOKEN or not self._allowed_origin():
            return False
        token = self.headers.get("X-Bridge-Token") or self.headers.get("X-Agent-Token") or ""
        return bool(token) and secrets.compare_digest(token.encode("utf-8"), AUTH_TOKEN.encode("ascii"))

    def do_OPTIONS(self):
        origin = self.headers.get("Origin", "")
        if not re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
            self._send_json(403, {"ok": False, "error": "Origin blocked"})
            return
        self._send_json(200, {"ok": True})

    def _forward_school_ai(self, method):
        if self.client_address[0] != "127.0.0.1" or not self._allowed_origin():
            self._send_json(403, {"ok": False, "error": "학교 AI 연결은 이 PC의 확장프로그램에서 사용하세요."})
            return
        route = SCHOOL_AI.route(self.path, method)
        if route is None:
            self._send_json(404, {"ok": False, "error": "지원하지 않는 학교 AI 경로입니다."})
            return
        try:
            body = None
            headers = {}
            if method == "POST":
                limit = MAX_FILE if route == "/v1/files" else 65536
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= limit:
                    self._send_json(413, {"ok": False, "error": "학교 AI 요청 크기 제한을 초과했습니다."})
                    return
                self.connection.settimeout(15)
                body = self.rfile.read(size)
                if len(body) != size:
                    raise ValueError("Incomplete request body")
                headers = {"Content-Type": self.headers.get_content_type()}
                if route == "/v1/files":
                    headers["X-Filename"] = self.headers.get("X-Filename", "attachment")
            status, result = SCHOOL_AI.forward(route, method, body, headers)
            self._send_json(status, result)
        except ConnectionError:
            self._send_json(502, {"ok": False, "error": "학교 AI 전용 앱에 연결할 수 없습니다. 외부 주소가 기존 브릿지로 전달되는지 확인하세요."})
        except (OSError, ValueError):
            self._send_json(502, {"ok": False, "error": "학교 AI 앱의 연결 또는 응답을 확인하지 못했습니다."})

    def do_POST(self):
        if self.path.startswith(SCHOOL_AI_PREFIX + "/"):
            self._forward_school_ai("POST")
            return
        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"ok": False, "error": "Invalid length"})
            return
        if length < 0 or length > 16 * 1024 * 1024:
            self._send_json(413, {"ok": False, "error": "Request too large"})
            return
        try:
            payload = _tolerant_json_loads(self.rfile.read(length).decode("utf-8")) if length else {}
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            self._send_json(400, {"ok": False, "error": f"Invalid JSON: {e}"})
            return

        if self.path.rstrip("/") == "/health":
            self._send_json(200, {
                "ok": True,
                "version": VERSION,
                "memoryVault": str(memory_engine.VAULT_ROOT),
                "manualPath": str(memory_engine.MANUAL_PATH)
            })
            return

        endpoint = self.path.rstrip("/")
        if endpoint not in ("", "/exec", "/tasks/start", "/tasks/status"):
            self._send_json(404, {"ok": False, "error": "Unknown endpoint"})
            return

        if not isinstance(payload, dict):
            self._send_json(400, {"ok": False, "error": "JSON object required"})
            return
        if endpoint == "/tasks/start":
            self._start_task(payload)
        elif endpoint == "/tasks/status":
            self._task_status(payload)
        else:
            self._execute(payload, self._send_json)

    def _start_task(self, payload):
        action = payload.get("action")
        if not isinstance(action, str) or action not in ASYNC_ACTIONS:
            self._send_json(400, {"ok": False, "error": "Unsupported background action"})
            return

        def execute():
            result = []
            self._execute(payload, lambda _status, data: result.append(data))
            return result[0]

        with TASK_LOCK:
            for task_id, (future, expires) in list(TASKS.items()):
                if future.done() and expires < time.monotonic():
                    del TASKS[task_id]
            active = sum(not future.done() for future, _ in TASKS.values())
            if active >= 12 or len(TASKS) >= 96:
                task_id = None
            else:
                task_id = secrets.token_urlsafe(18)
                TASKS[task_id] = (TASK_EXECUTOR.submit(execute), time.monotonic() + 900)
        if task_id is None:
            self._send_json(503, {"ok": False, "error": "Bridge task queue is full"})
            return
        self._send_json(202, {"ok": True, "taskId": task_id})

    def _task_status(self, payload):
        task_id = payload.get("taskId")
        with TASK_LOCK:
            task = TASKS.get(task_id) if isinstance(task_id, str) else None
            if task and task[0].done():
                TASKS[task_id] = (task[0], min(task[1], time.monotonic() + 60))
        if not task:
            self._send_json(404, {"ok": False, "error": "Bridge task not found"})
        elif task[0].done():
            self._send_json(200, {"ok": True, "done": True, "result": task[0].result()})
        else:
            self._send_json(200, {"ok": True, "done": False})

    def _execute(self, payload, respond):
        action = payload.get("action")
        try:
            if action not in ("ping", "get_system_status"):
                log_activity("Bridge", f"{action} 실행 중...", "running")
            if action == "ping":
                stats = memory_engine.get_memory_stats()
                ol = get_ollama_status()
                respond(200, {
                    "ok": True,
                    "version": VERSION,
                    "cwd": str(WORKSPACE_ROOT),
                    "projectDir": str(PROJECT_DIR),
                    "multimodalDir": str(MULTIMODAL_DIR),
                    "modelCacheDir": str(MODEL_CACHE_DIR),
                    "memoryVault": str(memory_engine.VAULT_ROOT),
                    "manualPath": stats["manualPath"],
                    "manualUpdatedAt": stats["manualUpdatedAt"],
                    "totalMemories": stats["totalMemories"],
                    "visionModel": "qwen2.5vl:3b",
                    "audioModel": "faster-whisper-large-v3-turbo",
                    "ttsModel": "edge-tts",
                    "ollamaRunning": ol.get("running", False),
                    "ollamaModels": ol.get("models", [])
                })

            elif action == "get_system_status":
                respond(200, get_system_status())

            elif action == "save_chat_turn":
                res = memory_engine.save_chat_turn(
                    session_id=payload.get("sessionId", "default"),
                    role=payload.get("role", "User"),
                    text=payload.get("text", ""),
                    source_pc=payload.get("sourcePc", "UnknownPC"),
                    title=payload.get("title", ""),
                    force=bool(payload.get("force", False))
                )
                respond(200, res)

            elif action == "save_chat_batch":
                _sid = payload.get("sessionId", "default")
                _tcount = len(payload.get("turns", []) or [])
                _stop_hb = threading.Event()
                _t0 = time.monotonic()
                def _hb_batch():
                    while not _stop_hb.wait(10.0):
                        _sec = int(time.monotonic() - _t0)
                        log_activity("Memory", f"save_chat_batch 진행 중 ({_sec}s 경과, session={_sid}, turns={_tcount})", "running")
                _th = threading.Thread(target=_hb_batch, name="batch-hb", daemon=True)
                _th.start()
                try:
                    res = memory_engine.save_chat_batch(
                        session_id=_sid,
                        turns=payload.get("turns", []),
                        source_pc=payload.get("sourcePc", "UnknownPC"),
                        title=payload.get("title", ""),
                        force=bool(payload.get("force", False))
                    )
                finally:
                    _stop_hb.set()
                    _th.join(timeout=0.5)
                respond(200, res)

            elif action == "save_knowledge":
                res = memory_engine.save_knowledge(
                    title=payload.get("title", "Untitled"),
                    content=payload.get("content", ""),
                    category=payload.get("category", "document"),
                    source_pc=payload.get("sourcePc", "Server")
                )
                respond(200, res)

            elif action == "recall_memory":
                res = memory_engine.recall_memory(
                    query=payload.get("query", ""),
                    top_k=int(payload.get("topK", 5)),
                    category=payload.get("category", "all"),
                    exclude_noise=bool(payload.get("excludeNoise", True))
                )
                respond(200, res)

            elif action == "save_manual":
                snapshot = get_system_status() if payload.get("includeSystemStatus", True) else None
                res = memory_engine.save_manual(
                    content=payload.get("content", ""),
                    title=payload.get("title", "시스템 상태 및 개선 기록"),
                    source_pc=payload.get("sourcePc", "UnknownPC"),
                    mode=payload.get("mode", "append"),
                    changelog=payload.get("changelog", ""),
                    chat_summary=payload.get("chatSummary", ""),
                    system_snapshot=snapshot,
                    mirror_path=PROJECT_MANUAL_MIRROR
                )
                respond(200, res)

            elif action == "load_manual":
                live_status = get_system_status() if payload.get("includeLiveStatus", True) else None
                res = memory_engine.load_manual(
                    live_status=live_status,
                    max_chars=int(payload.get("maxChars", 24000))
                )
                respond(200, res)

            elif action == "tts_speak":
                text = payload.get("text", "").strip()
                if not text:
                    respond(400, {"ok": False, "error": "text is required"})
                    return
                voice = payload.get("voice", "ko-KR-SunHiNeural")
                fname = payload.get("filename") or f"tts_{datetime.now().strftime('%Y%m%d_%H%M%S')}.mp3"
                out_path = TTS_DIR / os.path.basename(fname)
                asyncio.run(_run_edge_tts(text, out_path, voice))
                respond(200, {"ok": True, "path": str(out_path), "voice": voice})

            elif action == "write_file":
                target = resolve_safe_path(payload["path"])
                target.parent.mkdir(parents=True, exist_ok=True)
                content = payload.get("content", "")
                target.write_text(content, encoding="utf-8")
                respond(200, {"ok": True, "path": str(target), "bytes": len(content.encode("utf-8"))})

            elif action == "append_file":
                target = resolve_safe_path(payload["path"])
                target.parent.mkdir(parents=True, exist_ok=True)
                content = payload.get("content", "")
                with target.open("a", encoding="utf-8") as f:
                    f.write(content)
                respond(200, {"ok": True, "path": str(target)})

            elif action == "read_file":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"File not found: {target}"})
                    return
                text = target.read_text(encoding="utf-8", errors="replace")
                if payload.get("startLine") is not None or payload.get("endLine") is not None:
                    lines = text.splitlines(keepends=True)
                    total_lines = len(lines)
                    s_line = max(1, int(payload.get("startLine") or 1))
                    e_line = min(total_lines, int(payload.get("endLine") or (s_line + 199)))
                    max_chars = int(payload.get("maxChars", 14000))
                    chunk = "".join(lines[s_line - 1:e_line])
                    truncated = len(chunk) > max_chars or e_line < total_lines
                    if len(chunk) > max_chars:
                        chunk = chunk[:max_chars]
                    respond(200, {
                        "ok": True,
                        "path": str(target),
                        "totalLines": total_lines,
                        "range": f"{s_line}-{e_line}",
                        "truncated": truncated,
                        "nextLine": e_line + 1 if e_line < total_lines else None,
                        "content": chunk
                    })
                else:
                    offset = int(payload.get("offset", 0))
                    limit = int(payload.get("limit", 14000))
                    chunk = text[offset:offset + limit]
                    respond(200, {
                        "ok": True,
                        "path": str(target),
                        "totalLength": len(text),
                        "offset": offset,
                        "truncated": (offset + limit) < len(text),
                        "nextOffset": (offset + limit) if (offset + limit) < len(text) else None,
                        "content": chunk
                    })

            elif action == "patch_file":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"File not found: {target}"})
                    return
                find_str = payload.get("find")
                replace_str = payload.get("replace", "")
                if not isinstance(find_str, str) or not find_str:
                    respond(400, {"ok": False, "error": "find string is required"})
                    return
                raw = target.read_text(encoding="utf-8")
                count = raw.count(find_str)
                if count == 0:
                    respond(400, {"ok": False, "error": "find string not found in file"})
                    return
                replace_all = bool(payload.get("replaceAll", False))
                if count > 1 and not replace_all:
                    lines = raw.splitlines()
                    matches = []
                    pos = 0
                    while len(matches) < 5:
                        idx = raw.find(find_str, pos)
                        if idx == -1:
                            break
                        ln = raw[:idx].count("\n") + 1
                        s_ln = max(1, ln - 2)
                        e_ln = min(len(lines), ln + 3)
                        matches.append({"line": ln, "snippet": "\n".join(lines[s_ln-1:e_ln])})
                        pos = idx + len(find_str)
                    respond(400, {"ok": False, "error": f"find string matched {count} times; set replaceAll=true or provide more context", "matches": matches})
                    return
                if payload.get("backup", True):
                    shutil.copy2(target, target.with_suffix(target.suffix + ".bak"))
                updated = raw.replace(find_str, str(replace_str)) if replace_all else raw.replace(find_str, str(replace_str), 1)
                target.write_text(updated, encoding="utf-8")
                respond(200, {"ok": True, "path": str(target), "replacedCount": count if replace_all else 1})

            elif action == "list_plugins":
                pdir = BRIDGE_DIR / "plugins"
                pdir.mkdir(exist_ok=True)
                items = []
                for pf in sorted(pdir.glob("*.py")):
                    if pf.name.startswith("_"): continue
                    try:
                        spec = importlib.util.spec_from_file_location(pf.stem, str(pf))
                        mod = importlib.util.module_from_spec(spec)
                        spec.loader.exec_module(mod)
                        meta = getattr(mod, "META", {})
                        items.append({"name": pf.stem, "meta": meta})
                    except Exception as pe:
                        items.append({"name": pf.stem, "error": str(pe)})
                respond(200, {"ok": True, "plugins": items})

            elif action == "save_plugin":
                import py_compile as _pyc
                pname = re.sub(r'[^0-9A-Za-z_]', '_', str(payload.get("name", "")).strip())
                code = str(payload.get("code", ""))
                if not pname or not code.strip():
                    respond(400, {"ok": False, "error": "name and code are required"})
                    return
                pdir = BRIDGE_DIR / "plugins"
                pdir.mkdir(exist_ok=True)
                ptarget = pdir / f"{pname}.py"
                tmp = pdir / f"._{pname}.tmp.py"
                tmp.write_text(code, encoding="utf-8")
                try:
                    _pyc.compile(str(tmp), doraise=True)
                    spec = importlib.util.spec_from_file_location(pname, str(tmp))
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    if not callable(getattr(mod, "run", None)):
                        raise ValueError("plugin must define callable run(params)")
                except Exception as pe:
                    tmp.unlink(missing_ok=True)
                    respond(400, {"ok": False, "error": f"Plugin validation failed: {pe}"})
                    return
                if ptarget.exists():
                    shutil.copy2(ptarget, ptarget.with_suffix(".py.bak"))
                tmp.replace(ptarget)
                respond(200, {"ok": True, "name": pname, "path": str(ptarget), "meta": getattr(mod, "META", {})})

            elif action == "run_plugin":
                pname = re.sub(r'[^0-9A-Za-z_]', '_', str(payload.get("name", "")).strip())
                ptarget = BRIDGE_DIR / "plugins" / f"{pname}.py"
                if not ptarget.is_file():
                    respond(404, {"ok": False, "error": f"Plugin not found: {pname}"})
                    return
                spec = importlib.util.spec_from_file_location(pname, str(ptarget))
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                res = mod.run(payload.get("params") or {})
                respond(200, {"ok": True, "name": pname, "result": res})

            elif action == "read_image_base64":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"Image not found: {target}"})
                    return
                ext = target.suffix.lower().lstrip(".") or "jpeg"
                mime = "image/png" if ext == "png" else "image/jpeg"
                b64 = base64.b64encode(target.read_bytes()).decode("ascii")
                respond(200, {"ok": True, "path": str(target), "base64DataUrl": f"data:{mime};base64,{b64}"})

            elif action == "list_dir":
                target = resolve_safe_path(payload.get("path", "."))
                if not target.exists():
                    respond(404, {"ok": False, "error": f"Directory not found: {target}"})
                    return
                items = [
                    {"name": p.name, "isDir": p.is_dir(), "size": p.stat().st_size if p.is_file() else 0}
                    for p in sorted(target.iterdir())
                ]
                respond(200, {"ok": True, "path": str(target), "items": items})

            elif action == "save_screenshot":
                data_url = payload.get("base64DataUrl", "")
                if "," in data_url:
                    data_url = data_url.split(",", 1)[1]
                raw_bytes = base64.b64decode(data_url)
                fname = os.path.basename(payload.get("filename") or f"shot_{datetime.now().strftime('%Y%m%d_%H%M%S')}.jpg")
                out_path = SCREENSHOT_DIR / fname
                out_path.write_bytes(raw_bytes)
                respond(200, {"ok": True, "path": str(out_path), "sizeKB": round(len(raw_bytes) / 1024, 1)})

            elif action == "vision_analyze":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"Image not found: {target}"})
                    return
                prompt = payload.get("prompt", "Describe this image in detail, including all visible text, Chinese/Korean characters, formulas, and layout.")
                model = payload.get("model", "qwen2.5vl:3b")
                respond(200, analyze_image_ollama(target, prompt, model))

            elif action == "audio_transcribe":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"Audio/Video file not found: {target}"})
                    return
                lang = payload.get("language")
                model_size = payload.get("modelSize", "large-v3-turbo")
                model = get_whisper_model(model_size)
                segments, info = model.transcribe(str(target), language=lang, beam_size=3)
                seg_list = []
                full_lines = []
                for s in segments:
                    txt = s.text.strip()
                    seg_list.append({"start": round(s.start, 2), "end": round(s.end, 2), "text": txt})
                    full_lines.append(f"[{s.start:.1f}s - {s.end:.1f}s] {txt}")
                full_text = "\n".join(full_lines)
                out_txt_path = MULTIMODAL_DIR / f"{target.stem}_transcript.txt"
                out_txt_path.write_text(full_text, encoding="utf-8")
                memory_engine.save_knowledge(title=f"Transcript: {target.name}", content=full_text[:18000], category="transcript")
                respond(200, {
                    "ok": True,
                    "path": str(target),
                    "modelSize": model_size,
                    "transcriptFile": str(out_txt_path),
                    "language": info.language,
                    "durationSec": round(info.duration, 2),
                    "totalLength": len(full_text),
                    "transcript": full_text[:30000],
                    "segments": seg_list[:200]
                })

            elif action == "pdf_to_images":
                import fitz
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"PDF not found: {target}"})
                    return
                doc = fitz.open(str(target))
                pages = payload.get("pages") or list(range(1, min(len(doc), 5) + 1))
                dpi = int(payload.get("dpi", 150))
                saved_pages = []
                for pno in pages:
                    if 1 <= int(pno) <= len(doc):
                        page = doc[int(pno) - 1]
                        pix = page.get_pixmap(dpi=dpi)
                        out_img = MULTIMODAL_DIR / f"{target.stem}_p{pno}.jpg"
                        pix.save(str(out_img))
                        saved_pages.append(str(out_img))
                respond(200, {"ok": True, "totalPages": len(doc), "images": saved_pages})

            elif action == "extract_keyframes":
                target = resolve_safe_path(payload["path"])
                if not target.exists():
                    respond(404, {"ok": False, "error": f"Video not found: {target}"})
                    return
                fps = float(payload.get("fps", 0.5))
                max_frames = int(payload.get("maxFrames", 6))
                prefix = f"{target.stem}_{datetime.now().strftime('%H%M%S')}"
                out_pattern = str(MULTIMODAL_DIR / f"{prefix}_%02d.jpg")
                subprocess.run(
                    ["ffmpeg", "-y", "-i", str(target), "-vf", f"fps={fps},scale=1280:-1", "-vframes", str(max_frames), out_pattern],
                    capture_output=True,
                    timeout=120,
                    creationflags=0x08000000 if os.name == 'nt' else 0
                )
                frames = [str(p) for p in sorted(MULTIMODAL_DIR.glob(f"{prefix}_*.jpg"))]
                respond(200, {"ok": True, "frames": frames})

            elif action == "powershell":
                cwd = resolve_safe_path(payload["cwd"]) if payload.get("cwd") else MULTIMODAL_DIR
                cwd.mkdir(parents=True, exist_ok=True)
                res = run_ps_encoded(payload.get("command", ""), cwd, payload.get("timeout", 60))
                respond(200, res)

            elif action == "aider":
                res = run_aider_safe(payload)
                respond(200, res)

            elif action == "get_storage_config":
                respond(200, {
                    "ok": True,
                    "vaultDir": str(memory_engine.VAULT_ROOT),
                    "workspaceDir": str(WORKSPACE_ROOT),
                    "screenshotDir": str(SCREENSHOT_DIR),
                    "configFile": str(_STORAGE_CFG_PATH)
                })

            elif action == "set_storage_config":
                cfg = _read_storage_cfg()
                vdir = str(payload.get("vaultDir") or "").strip()
                wdir = str(payload.get("workspaceDir") or "").strip()
                if vdir:
                    cfg["vaultDir"] = str(Path(vdir).resolve())
                    memory_engine.set_vault_root(cfg["vaultDir"])
                if wdir:
                    cfg["workspaceDir"] = str(Path(wdir).resolve())
                    globals()["WORKSPACE_ROOT"] = Path(cfg["workspaceDir"]).resolve()
                    globals()["SCREENSHOT_DIR"] = globals()["WORKSPACE_ROOT"] / "screenshots"
                    WORKSPACE_ROOT.mkdir(parents=True, exist_ok=True)
                    SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
                _STORAGE_CFG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
                stats = memory_engine.get_memory_stats()
                respond(200, {
                    "ok": True,
                    "vaultDir": str(memory_engine.VAULT_ROOT),
                    "workspaceDir": str(WORKSPACE_ROOT),
                    "totalMemories": stats.get("totalMemories", 0),
                    "configFile": str(_STORAGE_CFG_PATH)
                })

            elif action == "cdp_targets":
                import urllib.request as _ur
                port = int(payload.get("port", 9222))
                with _ur.urlopen(f"http://127.0.0.1:{port}/json", timeout=3) as resp:
                    targets = json.loads(resp.read().decode("utf-8", errors="replace"))
                respond(200, {"ok": True, "port": port, "targets": targets})

            else:
                respond(400, {"ok": False, "error": f"Unsupported action: {action}"})

        except Exception as e:
            respond(500, {"ok": False, "error": str(e)})

    def log_message(self, fmt, *args):
        msg = fmt % args
        if any(p in msg for p in ('/health', '/tasks/status', '/bridge-status')):
            return
        sys.stdout.write(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}\n")


def _start_memory_hygiene_scheduler():
    def _loop():
        time.sleep(60)
        while True:
            try:
                ptarget = BRIDGE_DIR / "plugins" / "memory_hygiene.py"
                if ptarget.is_file():
                    spec = importlib.util.spec_from_file_location("memory_hygiene", str(ptarget))
                    mod = importlib.util.module_from_spec(spec)
                    spec.loader.exec_module(mod)
                    res = mod.run({"dryRun": False, "maxEmbed": 10})
                    log_activity("MemoryHygiene", f"정제 완료 ({res.get('totalBefore')}→{res.get('totalAfter')}건)", "ok")
                cs_target = BRIDGE_DIR / "plugins" / "cloud_sync.py"
                if cs_target.is_file() and (memory_engine.VAULT_ROOT / "firebase_service_account.json").is_file():
                    cs_spec = importlib.util.spec_from_file_location("cloud_sync", str(cs_target))
                    cs_mod = importlib.util.module_from_spec(cs_spec)
                    cs_spec.loader.exec_module(cs_mod)
                    cs_res = cs_mod.run({"mode": "both", "pushLimit": 40, "pullLimit": 80})
                    print(f"[CloudSync] {json.dumps(cs_res, ensure_ascii=False)}", flush=True)
            except Exception as exc:
                print(f"[MemoryHygiene] error: {exc}", flush=True)
            time.sleep(env_config.HYGIENE_INTERVAL)
    threading.Thread(target=_loop, daemon=True, name="memory-hygiene").start()


def _start_cloud_sync_scheduler():
    def _sync_loop():
        time.sleep(10)
        while True:
            try:
                cs_target = BRIDGE_DIR / "plugins" / "cloud_sync.py"
                if cs_target.is_file() and (memory_engine.VAULT_ROOT / "firebase_service_account.json").is_file():
                    cs_spec = importlib.util.spec_from_file_location("cloud_sync", str(cs_target))
                    cs_mod = importlib.util.module_from_spec(cs_spec)
                    cs_spec.loader.exec_module(cs_mod)
                    cs_res = cs_mod.run({"mode": "both", "pushLimit": 40, "pullLimit": 80, "timeout": 15})
                    log_activity("CloudSync", f"15분 자동 동기화 완료 (push={cs_res.get('pushedMemories')}, pull={cs_res.get('pulledMemories')})", "ok")
            except Exception as exc:
                print(f"[CloudSync-15m] error: {exc}", flush=True)
            time.sleep(env_config.CLOUD_SYNC_INTERVAL)
    threading.Thread(target=_sync_loop, daemon=True, name="cloud-sync-15m").start()


if __name__ == "__main__":
    if AUTH_TOKEN:
        ensure_ollama()
        _start_memory_hygiene_scheduler()
        _start_cloud_sync_scheduler()
    server = ReusableThreadingHTTPServer((HOST, PORT), BridgeHandler)
    print(f"GNFLHS Multimodal & Memory Bridge v{VERSION} running on http://{HOST}:{PORT}", flush=True)
    print(f"Models: {MODEL_CACHE_DIR} | Memory Vault: {memory_engine.VAULT_ROOT}", flush=True)
    print(f"System Manual: {memory_engine.MANUAL_PATH}", flush=True)
    server.serve_forever()