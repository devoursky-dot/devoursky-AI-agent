import base64, io, json, os, pathlib, subprocess, sys, tempfile, threading, time, traceback, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "4.6.5"
BASE_DIR = pathlib.Path(__file__).resolve().parent
CAPTURE_LOCK = threading.Lock()
PENDING_CAPTURE = None
ACTIVE_TASK_LOCK = threading.Lock()
ACTIVE_TASK = None

def _set_active_task(kind: str, detail: str = "", step: int = 0, total: int = 0):
    global ACTIVE_TASK
    with ACTIVE_TASK_LOCK:
        if not kind:
            ACTIVE_TASK = None
        else:
            ACTIVE_TASK = {
                "kind": kind,
                "detail": detail[:140],
                "step": step,
                "total": total,
                "startedAt": time.time(),
            }

def _hidden_subprocess_kwargs():
    if os.name != "nt":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        "startupinfo": si,
    }

def _to_text(val):
    if val is None:
        return ""
    if isinstance(val, bytes):
        return val.decode("utf-8", errors="replace")
    return str(val)

def run_powershell(cmd: str, timeout: int = 120):
    ps_cmd = (
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        + cmd
    )
    try:
        p = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            **_hidden_subprocess_kwargs(),
        )
        return {
            "ok": p.returncode == 0,
            "exitCode": p.returncode,
            "stdout": _to_text(p.stdout),
            "stderr": _to_text(p.stderr),
        }
    except subprocess.TimeoutExpired as e:
        return {
            "ok": False,
            "exitCode": -1,
            "stdout": _to_text(e.stdout),
            "stderr": f"Timeout after {timeout}s",
        }
    except Exception as e:
        return {"ok": False, "exitCode": -1, "stdout": "", "stderr": str(e)}

def list_monitors():
    import mss
    mss_cls = getattr(mss, "MSS", mss.mss)
    with mss_cls() as sct:
        mons = []
        for idx, m in enumerate(sct.monitors):
            label = "전체 모니터 통합" if idx == 0 else f"모니터 {idx} ({m['width']}x{m['height']})"
            mons.append({"index": idx, "label": label, "width": m["width"], "height": m["height"]})
        return {"ok": True, "monitors": mons}

def capture_screen(monitor_idx: int = 1, max_width: int = 0, quality: int = 85):
    import mss
    mss_cls = getattr(mss, "MSS", mss.mss)
    with mss_cls() as sct:
        try:
            idx = int(monitor_idx)
        except Exception:
            idx = 1
        if idx < 0 or idx >= len(sct.monitors):
            idx = 1 if len(sct.monitors) > 1 else 0
        mon = sct.monitors[idx]

        # 기본 리사이즈 상한: 단일 모니터 1920px, 전체 통합 모니터 2560px (대용량 PNG로 인한 전송/업로드 타임아웃 방지)
        if max_width <= 0:
            max_width = 2560 if idx == 0 else 1920

        img = None
        shot = None
        mss_err = None
        try:
            shot = sct.grab(mon)
        except Exception as e:
            mss_err = e

        if shot is not None:
            orig_w, orig_h = shot.width, shot.height
            try:
                from PIL import Image
                img = Image.frombytes("RGB", shot.size, shot.rgb)
            except Exception:
                img = None
        else:
            # mss BitBlt 실패 시 PIL.ImageGrab 폴백 시도
            try:
                from PIL import ImageGrab
                bbox = (mon["left"], mon["top"], mon["left"] + mon["width"], mon["top"] + mon["height"])
                img = ImageGrab.grab(bbox=bbox, all_screens=True).convert("RGB")
                orig_w, orig_h = img.width, img.height
            except Exception as e2:
                return {"ok": False, "error": f"화면 캡처 실패 (mss={mss_err}, ImageGrab={e2})"}

        mime = "image/jpeg"
        out_w, out_h = orig_w, orig_h
        if img is not None:
            from PIL import Image
            if img.width > max_width:
                ratio = max_width / float(img.width)
                img = img.resize((max_width, max(1, int(img.height * ratio))), Image.LANCZOS)
            out_w, out_h = img.width, img.height
            buf = io.BytesIO()
            q = max(50, min(95, int(quality)))
            img.save(buf, format="JPEG", quality=q, optimize=True)
            img_bytes = buf.getvalue()
        else:
            import mss.tools
            mime = "image/png"
            img_bytes = mss.tools.to_png(shot.rgb, shot.size)

        b64 = base64.b64encode(img_bytes).decode("ascii")
        return {
            "ok": True,
            "monitor": idx,
            "width": out_w,
            "height": out_h,
            "origWidth": orig_w,
            "origHeight": orig_h,
            "bytes": len(img_bytes),
            "mime": mime,
            "dataUrl": f"data:{mime};base64,{b64}",
        }


def _pack_zip_to_data_url(paths, zip_name="archive.zip", max_bytes=12 * 1024 * 1024):
    if isinstance(paths, (str, pathlib.Path)):
        paths = [str(paths)]
    if not isinstance(paths, list) or not paths:
        return {"ok": False, "error": "paths must be a non-empty list or string"}
    if not zip_name.lower().endswith(".zip"):
        zip_name += ".zip"

    exclude_dirs = {"__pycache__", ".git", "node_modules", "logs", "vault", "lkg"}
    exclude_exts = {".pyc", ".tmp", ".log", ".sqlite-wal", ".sqlite-shm", ".pid"}

    buf = io.BytesIO()
    file_count = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for raw in paths:
            p = pathlib.Path(str(raw)).expanduser()
            if not p.exists():
                return {"ok": False, "error": f"Path not found: {p}"}
            if p.is_file():
                zf.write(p, arcname=p.name)
                file_count += 1
            elif p.is_dir():
                base_name = p.name
                for root, dirs, files in os.walk(p):
                    dirs[:] = [d for d in dirs if d not in exclude_dirs]
                    for fn in files:
                        fp = pathlib.Path(root) / fn
                        if fp.suffix.lower() in exclude_exts:
                            continue
                        rel = fp.relative_to(p)
                        zf.write(fp, arcname=str(pathlib.Path(base_name) / rel))
                        file_count += 1

    zip_bytes = buf.getvalue()
    if len(zip_bytes) > max_bytes:
        return {"ok": False, "error": f"Zip size ({len(zip_bytes)} bytes) exceeds max_bytes ({max_bytes})"}

    tmp_dir = pathlib.Path(tempfile.gettempdir()) / "ai_agent_zips"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_file = tmp_dir / f"{int(time.time() * 1000)}_{zip_name}"
    out_file.write_bytes(zip_bytes)

    b64 = base64.b64encode(zip_bytes).decode("ascii")
    return {
        "ok": True,
        "fileName": zip_name,
        "savedPath": str(out_file),
        "fileCount": file_count,
        "bytes": len(zip_bytes),
        "mime": "application/zip",
        "dataUrl": f"data:application/zip;base64,{b64}",
    }

def _apply_patch_file(path_str: str, patches: list):
    p = pathlib.Path(path_str)
    if not p.exists() or not p.is_file():
        return {"ok": False, "error": f"File not found: {p}"}
    text = p.read_text(encoding="utf-8")
    applied = 0
    for idx, item in enumerate(patches):
        if not isinstance(item, dict):
            return {"ok": False, "error": f"Patch #{idx+1} must be an object"}
        old = str(item.get("old", ""))
        new = str(item.get("new", ""))
        count = int(item.get("count", 1))
        if not old:
            return {"ok": False, "error": f"Patch #{idx+1} missing 'old' text"}
        if old not in text:
            return {"ok": False, "error": f"Patch #{idx+1} target not found in {p.name}"}
        if count <= 0:
            text = text.replace(old, new)
        else:
            text = text.replace(old, new, count)
        applied += 1
    p.write_text(text, encoding="utf-8")
    return {"ok": True, "path": str(p), "applied": applied, "bytes": p.stat().st_size}

def execute_action(act: dict):
    global PENDING_CAPTURE
    if not isinstance(act, dict):
        return {"ok": False, "error": "Invalid action object"}
    kind = str(act.get("action", "") or "")
    if kind == "powershell":
        return run_powershell(str(act.get("command", "")), int(act.get("timeout", 120)))
    if kind == "read_file":
        p = pathlib.Path(str(act.get("path", "")))
        if not p.exists():
            return {"ok": False, "error": f"File not found: {p}"}
        return {"ok": True, "content": p.read_text(encoding="utf-8", errors="replace")[:50000]}
    if kind == "write_file":
        p = pathlib.Path(str(act.get("path", "")))
        p.parent.mkdir(parents=True, exist_ok=True)
        content = str(act.get("content", ""))
        if bool(act.get("append", False)) and p.exists():
            with p.open("a", encoding="utf-8") as f:
                f.write(content)
        else:
            p.write_text(content, encoding="utf-8")
        return {"ok": True, "path": str(p), "bytes": p.stat().st_size, "appended": bool(act.get("append", False))}
    if kind == "patch_file":
        patches = act.get("patches")
        if patches is None and "old" in act:
            patches = [{"old": act.get("old", ""), "new": act.get("new", ""), "count": act.get("count", 1)}]
        if not isinstance(patches, list) or not patches:
            return {"ok": False, "error": "patch_file requires 'patches' list or 'old'/'new'"}
        return _apply_patch_file(str(act.get("path", "")), patches)
    if kind == "pack_zip":
        return _pack_zip_to_data_url(
            act.get("paths") or act.get("path"),
            str(act.get("zipName") or act.get("fileName") or "archive.zip"),
            int(act.get("maxBytes", 12 * 1024 * 1024)),
        )
    if kind == "list_dir":
        p = pathlib.Path(str(act.get("path", ".")))
        if not p.exists() or not p.is_dir():
            return {"ok": False, "error": f"Directory not found: {p}"}
        items = []
        for child in sorted(p.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower()))[:300]:
            items.append({
                "name": child.name,
                "isDir": child.is_dir(),
                "size": 0 if child.is_dir() else child.stat().st_size,
            })
        return {"ok": True, "path": str(p.resolve()), "items": items}
    if kind == "file_exists":
        p = pathlib.Path(str(act.get("path", "")))
        return {"ok": True, "path": str(p), "exists": p.exists(), "isDir": p.is_dir() if p.exists() else False}
    if kind == "search_memories":
        import importlib, memory_organizer
        importlib.reload(memory_organizer)
        return memory_organizer.search_memories(
            query=act.get("query", ""),
            parent_category=act.get("parent_category", ""),
            sub_category=act.get("sub_category", ""),
            outcome=act.get("outcome", ""),
            limit=int(act.get("limit", 10))
        )
    if kind == "get_project_brief":
        import importlib, memory_organizer
        importlib.reload(memory_organizer)
        return memory_organizer.get_project_brief(act.get("project", ""))
    if kind == "get_memory_tree":
        import importlib, memory_organizer
        importlib.reload(memory_organizer)
        return memory_organizer.get_memory_tree()
    if kind == "manage_memories":
        import importlib, memory_organizer
        importlib.reload(memory_organizer)
        return memory_organizer.manage_memories(act.get("operations") or [], bool(act.get("replaceAll", False)))
    if kind == "save_structured_memories":
        import memory_organizer
        return memory_organizer.save_structured_memories(act.get("items") or [])
    if kind == "list_monitors":
        return list_monitors()
    if kind == "capture_screen":
        return capture_screen(
            int(act.get("monitor", 1)),
            int(act.get("maxWidth", 0)),
            int(act.get("quality", 85)),
        )
    if kind == "push_capture":
        res = capture_screen(
            int(act.get("monitor", 1)),
            int(act.get("maxWidth", 0)),
            int(act.get("quality", 85)),
        )
        if not res.get("ok"):
            return {"ok": False, "queued": False, "error": res.get("error", "capture_screen failed")}
        cap_id = int(time.time() * 1000)
        with CAPTURE_LOCK:
            PENDING_CAPTURE = {
                "id": cap_id,
                "monitor": res["monitor"],
                "width": res["width"],
                "height": res["height"],
                "bytes": res.get("bytes", 0),
                "prompt": str(act.get("prompt") or "현재 PC 전체 화면 캡처입니다. 확인해 주세요."),
                "dataUrl": res["dataUrl"],
            }
        return {"ok": True, "queued": True, "id": cap_id, "monitor": res["monitor"], "bytes": res.get("bytes", 0)}
    if kind == "poll_capture":
        peek = bool(act.get("peek", False))
        with CAPTURE_LOCK:
            item = PENDING_CAPTURE
            if not peek:
                PENDING_CAPTURE = None
        return {"ok": True, "hasCapture": item is not None, "capture": item}
    if kind == "ack_capture":
        ack_id = act.get("id")
        cleared = False
        with CAPTURE_LOCK:
            if PENDING_CAPTURE is not None and (ack_id is None or PENDING_CAPTURE.get("id") == ack_id):
                PENDING_CAPTURE = None
                cleared = True
        return {"ok": True, "cleared": cleared}
    if kind == "launch_overlay":
        script = BASE_DIR / "capture_overlay.py"
        if not script.exists():
            return {"ok": False, "error": "capture_overlay.py not found"}
        pyw = pathlib.Path(sys.executable).with_name("pythonw.exe")
        exe = str(pyw) if pyw.exists() else sys.executable
        flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen(
            [exe, str(script)],
            cwd=str(BASE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=flags,
        )
        return {"ok": True, "launched": str(script)}
    return {"ok": False, "error": f"Unknown action: {kind}"}

class WorkerHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path == "/health":
            with ACTIVE_TASK_LOCK:
                task_copy = dict(ACTIVE_TASK) if ACTIVE_TASK else None
            if task_copy:
                task_copy["elapsedSec"] = round(time.time() - task_copy["startedAt"], 1)
            return self._send(200, {"ok": True, "version": VERSION, "pid": os.getpid(), "ts": time.time(), "activeTask": task_copy})
        return self._send(404, {"ok": False, "error": "Not Found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8", errors="replace"))
        except Exception as e:
            return self._send(400, {"ok": False, "error": f"Invalid JSON: {e}"})
        if self.path == "/exec":
            actions = data.get("actions") or []
            results = []
            try:
              for i, a in enumerate(actions, 1):
                act_name = a.get("action") if isinstance(a, dict) else "invalid"
                adetail = str(a.get("command") or a.get("path") or a.get("url") or "") if isinstance(a, dict) else ""
                _set_active_task(act_name, adetail, i, len(actions))
                try:
                    res = execute_action(a)
                    if not isinstance(res, dict):
                        res = {"ok": True, "value": res}
                except Exception as e:
                    print(f"[worker] action '{act_name}' error: {e}\n{traceback.format_exc()}", file=sys.stderr, flush=True)
                    res = {"ok": False, "error": f"{type(e).__name__}: {e}"}
                results.append({"step": i, "action": act_name, "ok": bool(res.get("ok", False)), "result": res})
              return self._send(200, {
                "ok": all(item["ok"] for item in results) if results else True,
                "agentVersion": VERSION,
                "batchCount": len(actions),
                "executed": len(results),
                "results": results,
              })
            finally:
              _set_active_task("")
        return self._send(404, {"ok": False, "error": "Not Found"})

class ReusableWorkerServer(ThreadingHTTPServer):
    daemon_threads = True

def main():
    srv = ReusableWorkerServer(("127.0.0.1", 0), WorkerHandler)
    print(json.dumps({"ready": True, "port": srv.server_address[1], "pid": os.getpid(), "version": VERSION}), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()

if __name__ == "__main__":
    main()
