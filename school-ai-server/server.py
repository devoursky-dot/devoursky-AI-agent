"""Portable GNFLHS inference gateway for the school PC."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
import shutil
import socket
import secrets
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.parse import unquote
from urllib.request import ProxyHandler, Request, build_opener


HOME = Path(__file__).resolve().parent
MAX_FILE = 15 * 1024 * 1024
MAX_STORAGE = 128 * 1024 * 1024
TTL = 3600
TASK_MODELS = {"chat": "chat_model", "analyze_image": "vision_model"}
FILE_TYPES = {
    "text/plain", "text/markdown", "text/csv", "application/json",
    "image/jpeg", "image/png", "image/webp", "audio/wav", "audio/x-wav",
    "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm", "audio/flac",
}


def whisper_folder(config):
    explicit = config.get("whisper_model_dir")
    if explicit:
        model = Path(explicit)
        return model if (model / "model.bin").is_file() else None
    home = Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface")
    roots = (home, home / "hub", Path(r"E:\AI_Models\huggingface"))
    for root in roots:
        snapshots = root / "models--mobiuslabsgmbh--faster-whisper-large-v3-turbo" / "snapshots"
        for directory in sorted(snapshots.glob("*")):
            if (directory / "model.bin").is_file() and (directory / "config.json").is_file():
                return directory
    return None


@dataclass
class Artifact:
    name: str
    mime: str
    data: bytes
    created: float


class Gateway:
    def __init__(self, config):
        self.config = config
        self.allowed_clients = tuple(ipaddress.ip_network(value, strict=False)
                                     for value in config.get("allowed_clients", []))
        if any(network.prefixlen == 0 for network in self.allowed_clients):
            raise ValueError("Configure specific client addresses or private networks")
        self.whisper_folder = whisper_folder(config)
        self.artifacts = {}
        self.jobs = {}
        self.lock = threading.RLock()
        self.executor = ThreadPoolExecutor(max_workers=1)
        self.mark = time.monotonic
        self.opener = build_opener(ProxyHandler({}))
        self.whisper = None

    def ollama(self, path, payload=None, timeout=4):
        request = Request("http://127.0.0.1:11434" + path,
                          data=json.dumps(payload).encode() if payload is not None else None,
                          headers={"Content-Type": "application/json"})
        with self.opener.open(request, timeout=timeout) as response:
            return json.load(response)

    def capabilities(self):
        try:
            installed = {model["name"] for model in self.ollama("/api/tags")["models"]}
        except (OSError, ValueError, KeyError, TypeError):
            installed = set()
        tasks = {task: self.config[key] for task, key in TASK_MODELS.items()
                 if self.config.get(key) in installed}
        if self.whisper_folder:
            from importlib.util import find_spec
            if find_spec("faster_whisper") is not None:
                tasks["transcribe"] = "faster-whisper"
        return tasks

    def prune(self):
        cutoff = self.mark() - TTL
        for key, item in list(self.artifacts.items()):
            if item.created < cutoff:
                del self.artifacts[key]
        for key, job in list(self.jobs.items()):
            if job["state"] in {"done", "failed"} and job["updated"] < cutoff:
                del self.jobs[key]

    def store(self, name, mime, data):
        if not data or len(data) > MAX_FILE or mime not in FILE_TYPES:
            raise ValueError("Unsupported file type or file exceeds 15 MiB")
        name = re.sub(r'[^0-9A-Za-z._ -]', '_', Path(name.replace("\\", "/")).name)[:120].strip(" .") or "attachment"
        with self.lock:
            self.prune()
            if len(self.artifacts) >= 128 or sum(len(item.data) for item in self.artifacts.values()) + len(data) > MAX_STORAGE:
                raise ValueError("School AI file storage is full")
            key = secrets.token_urlsafe(18)
            self.artifacts[key] = Artifact(name, mime, data, self.mark())
        return {"fileId": key, "name": name, "mime": mime, "bytes": len(data)}

    def submit(self, payload):
        task = payload.get("task")
        if task not in {"chat", "analyze_image", "transcribe"}:
            raise ValueError("Unsupported AI task")
        prompt = payload.get("prompt", "")
        if not isinstance(prompt, str) or len(prompt) > 16000 or (task != "transcribe" and not prompt.strip()):
            raise ValueError("A text prompt of up to 16,000 characters is required")
        file_ids = payload.get("fileIds", [])
        if not isinstance(file_ids, list) or len(file_ids) > 4 or any(not isinstance(key, str) for key in file_ids):
            raise ValueError("At most four file IDs are allowed")
        with self.lock:
            self.prune()
            try:
                files = [self.artifacts[key] for key in file_ids]
            except KeyError:
                raise ValueError("Input file is unavailable or expired") from None
            images = [item for item in files if item.mime.startswith("image/")]
            audio = [item for item in files if item.mime.startswith("audio/")]
            if task == "chat" and (images or audio):
                raise ValueError("Use analyze_image for images or transcribe for audio")
            if task == "analyze_image" and (not images or audio):
                raise ValueError("Image analysis requires an image file")
            if task == "transcribe" and (len(audio) != 1 or len(files) != 1):
                raise ValueError("Transcription requires one audio file")
            if sum(len(item.data) for item in files) > MAX_FILE:
                raise ValueError("Combined inputs exceed 15 MiB")
            if any(len(item.data) > 65536 for item in files if item not in images and item not in audio):
                raise ValueError("Text inputs are limited to 64 KiB per file")
            if len(self.jobs) >= 128 or sum(job["state"] in {"queued", "running"} for job in self.jobs.values()) >= 4:
                raise ValueError("School AI queue is full")
            key = secrets.token_urlsafe(18)
            self.jobs[key] = {"state": "queued", "updated": self.mark()}
            self.executor.submit(self.run, key, task, prompt, files, payload.get("resultFile") is True)
        return key

    def run(self, key, task, prompt, files, result_file):
        with self.lock:
            self.jobs[key].update(state="running", updated=self.mark())
        try:
            model = self.capabilities().get(task)
            if not model:
                raise ValueError("Requested school model is not ready or installed")
            if task == "transcribe":
                if self.whisper is None:
                    from faster_whisper import WhisperModel
                    self.whisper = WhisperModel(str(self.whisper_folder),
                                               device=self.config.get("whisper_device", "cpu"),
                                               compute_type=self.config.get("whisper_compute_type", "int8"),
                                               local_files_only=True)
                with tempfile.TemporaryDirectory() as folder:
                    path = Path(folder) / files[0].name
                    path.write_bytes(files[0].data)
                    segments, _ = self.whisper.transcribe(str(path))
                    text = " ".join(part.text.strip() for part in segments)
            else:
                parts = [prompt]
                images = []
                for item in files:
                    if item.mime.startswith("image/"):
                        images.append(base64.b64encode(item.data).decode())
                    else:
                        parts.append(f"File {item.name}:\n" + item.data.decode("utf-8", errors="replace"))
                message = {"role": "user", "content": "\n\n".join(parts)}
                if images:
                    message["images"] = images
                answer = self.ollama("/api/chat", {"model": model, "stream": False,
                                                   "messages": [message], "options": {"num_predict": 2048}}, 210)
                text = answer["message"]["content"].strip()
            if not text:
                raise ValueError("School model returned an empty result")
            output = {"text": text, "model": model}
            if result_file:
                output["file"] = self.store("school-ai-result.txt", "text/plain", text.encode())
            with self.lock:
                self.jobs[key].update(state="done", updated=self.mark(), result=output)
        except Exception as error:
            with self.lock:
                self.jobs[key].update(state="failed", updated=self.mark(),
                                      error=str(error)[:500] or type(error).__name__)


class Handler(BaseHTTPRequestHandler):
    timeout = 30

    def log_message(self, *_):
        pass

    def send_json(self, status, data=None):
        body = json.dumps(data, ensure_ascii=False).encode() if data is not None else b""
        self.send_response(status)
        self.send_header("Cache-Control", "no-store")
        origin = self.headers.get("Origin", "")
        if re.fullmatch(r"chrome-extension://[a-p]{32}", origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Filename")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        if status != 204:
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_json(204)

    def authorized(self):
        origin = self.headers.get("Origin", "")
        client = ipaddress.ip_address(self.client_address[0])
        local = client.is_loopback or self.client_address[0] == self.connection.getsockname()[0]
        allowed = local or any(client in network for network in self.server.gateway.allowed_clients)
        return allowed and (not origin or bool(re.fullmatch(r"chrome-extension://[a-p]{32}", origin)))

    def read_body(self, limit):
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= limit:
            raise ValueError("Invalid request size")
        data = self.rfile.read(size)
        if len(data) != size:
            raise ValueError("Incomplete request body")
        return data

    def dispatch(self, method):
        if self.path == "/ready" and method == "GET" and ipaddress.ip_address(self.client_address[0]).is_loopback:
            self.send_json(200, {"ok": True})
            return
        if not self.authorized():
            self.send_json(403, {"ok": False, "error": "School AI is unavailable from this network or page"})
            return
        gw = self.server.gateway
        if method == "GET" and self.path == "/v1/health":
            self.send_json(200, {"ok": True, "service": "gnflhs-school-ai", "tasks": gw.capabilities()})
        elif method == "POST" and self.path == "/v1/files":
            name = unquote(self.headers.get("X-Filename", "attachment"))
            info = gw.store(name, self.headers.get_content_type(), self.read_body(MAX_FILE))
            self.send_json(201, {"ok": True, **info})
        elif method == "POST" and self.path == "/v1/jobs":
            payload = json.loads(self.read_body(65536))
            if not isinstance(payload, dict):
                raise ValueError("JSON object required")
            self.send_json(202, {"ok": True, "jobId": gw.submit(payload)})
        elif method == "GET" and re.fullmatch(r"/v1/(jobs|files)/[\w-]+", self.path):
            _, _, kind, key = self.path.split("/")
            with gw.lock:
                gw.prune()
                item = (gw.jobs if kind == "jobs" else gw.artifacts).get(key)
                if isinstance(item, dict):
                    item = {k: v for k, v in item.items() if k != "updated"}
            if item is None:
                self.send_json(404, {"ok": False, "error": "Job or file not found"})
            elif kind == "jobs":
                self.send_json(200, {"ok": True, **item})
            else:
                self.send_json(200, {"ok": True, "name": item.name, "mime": item.mime,
                                     "base64": base64.b64encode(item.data).decode()})
        else:
            self.send_json(404, {"ok": False, "error": "Unknown school AI endpoint"})

    def handle_request(self, method):
        try:
            self.dispatch(method)
        except (ValueError, TypeError) as error:
            self.send_json(400, {"ok": False, "error": str(error)[:500]})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")


class SchoolHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    tls_context = None

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def get_request(self):
        connection, address = super().get_request()
        if self.tls_context:
            connection = self.tls_context.wrap_socket(connection, server_side=True, do_handshake_on_connect=False)
        return connection, address


def make_server(config):
    host = config.get("host", "127.0.0.1")
    cert, key = config.get("tls_cert"), config.get("tls_key")
    external = not ipaddress.ip_address(host).is_loopback
    if (cert is None) != (key is None) or (not cert and external and config.get("allow_http") is not True):
        raise ValueError("Non-loopback listeners require TLS or an explicit allow_http setting")
    gateway = Gateway(config)
    if external and not gateway.allowed_clients:
        raise ValueError("Non-loopback listeners require allowed_clients")
    context = None
    if cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(cert, key)
    server = SchoolHTTPServer((host, int(config.get("port", 18765))), Handler)
    server.gateway = gateway
    server.tls_context = context
    return server


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--config", type=Path, default=HOME / "settings.json")
    args = parser.parse_args()
    if args.init:
        config = json.loads((HOME / "settings.example.json").read_text(encoding="utf-8"))
        with args.config.open("x", encoding="utf-8") as target:
            json.dump(config, target, indent=2)
        return
    config = json.loads(args.config.read_text(encoding="utf-8-sig"))
    server = make_server(config)
    executable = (config.get("ollama_exe") or shutil.which("ollama")
                  or str(Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Ollama/ollama.exe"))
    try:
        server.gateway.ollama("/api/tags")
    except (OSError, ValueError):
        if Path(executable).is_file():
            env = os.environ.copy()
            env["OLLAMA_HOST"] = "127.0.0.1:11434"
            if config.get("ollama_models"):
                env["OLLAMA_MODELS"] = config["ollama_models"]
            subprocess.Popen([executable, "serve"], env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    with server:
        print(f"School AI API listening on {server.server_address}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
