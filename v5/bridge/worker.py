import base64, io, json, os, pathlib, subprocess, sys, tempfile, threading, time, traceback, zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "5.2.0"
from protocol import BASE as BASE_DIR, Artifacts, atomic_write, validate_zip, walk_artifacts, MAX_ARTIFACT, MAX_EXPANDED, MAX_FILES
ARTIFACTS = Artifacts()
CAPTURE_LOCK = threading.Lock()
CAPTURE_QUEUE_PATH = BASE_DIR / "data" / "capture-queue.json"
try:
    CAPTURE_QUEUE = json.loads(CAPTURE_QUEUE_PATH.read_text("utf-8"))
except (OSError, ValueError):
    CAPTURE_QUEUE = []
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
    timeout = max(1, min(120, int(timeout)))
    ps_cmd = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' + cmd
    try:
        p = subprocess.Popen(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps_cmd],
             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
             encoding='utf-8', errors='replace', **_hidden_subprocess_kwargs())
        try:
            stdout, stderr = p.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            subprocess.run(['taskkill', '/F', '/T', '/PID', str(p.pid)], capture_output=True, timeout=5, **_hidden_subprocess_kwargs())
            try:
                stdout, stderr = p.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
                return {'ok': False, 'exitCode': -1, 'error': 'Process tree timeout; manual inspection required'}
            return {'ok': False, 'exitCode': -1, 'stdout': stdout, 'stderr': f'Timeout after {timeout}s; process tree terminated'}
        return {'ok': p.returncode == 0, 'exitCode': p.returncode, 'stdout': stdout, 'stderr': stderr}
    except Exception as e:
        return {'ok': False, 'exitCode': -1, 'stdout': '', 'stderr': str(e)}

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

        return {
            "ok": True,
            "monitor": idx,
            "width": out_w,
            "height": out_h,
            "origWidth": orig_w,
            "origHeight": orig_h,
            "bytes": len(img_bytes),
            "mime": mime,
            **ARTIFACTS.put(img_bytes, f"screen_{int(time.time()*1000)}.jpg" if mime == "image/jpeg" else "screen.png", mime),
        }


def _pack_zip_to_data_url(paths, zip_name="archive.zip", max_bytes=MAX_ARTIFACT):
    import hashlib
    if isinstance(paths, (str, pathlib.Path)):
        paths = [str(paths)]
    if not isinstance(paths, list) or not paths or len(paths) > 100:
        return {"ok": False, "error": "Expected 1..100 paths"}
    zip_name = pathlib.PureWindowsPath(str(zip_name)).name
    if not zip_name.lower().endswith('.zip'):
        zip_name += '.zip'
    excluded = {'__pycache__', '.git', 'node_modules', 'logs', 'vault', 'lkg', 'data'}
    manifest = {"schema": "gnfl.bundle/1", "files": []}
    total = 0
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for index, raw in enumerate(paths):
            original = pathlib.Path(str(raw)).expanduser()
            if original.is_symlink() or (hasattr(original, 'is_junction') and original.is_junction()):
                raise ValueError('Symlink/junction sources are not allowed')
            root = original.resolve(strict=True)
            files = [root] if root.is_file() else []
            if root.is_dir():
                for current, dirs, names in os.walk(root, followlinks=False):
                    dirs[:] = sorted(d for d in dirs if d not in excluded and not (pathlib.Path(current)/d).is_symlink()
                                     and not (hasattr(pathlib.Path(current)/d, 'is_junction') and (pathlib.Path(current)/d).is_junction()))
                    files.extend(pathlib.Path(current)/name for name in sorted(names))
                    if len(files) > MAX_FILES:
                        raise ValueError('Too many files')
            for f in files:
                if f.is_symlink() or f.suffix.lower() in {'.pyc', '.log', '.pid', '.tmp'}:
                    continue
                if not f.resolve().is_relative_to(root if root.is_dir() else root.parent):
                    raise ValueError('File escapes source directory')
                if f.stat().st_size > 16 * 1024 * 1024:
                    raise ValueError('Single file exceeds 16 MiB')
                content = f.read_bytes()
                total += len(content)
                if total > MAX_EXPANDED or len(manifest['files']) >= MAX_FILES - 1:
                    raise ValueError('Archive input limit exceeded')
                relative = f.relative_to(root).as_posix() if root.is_dir() else root.name
                entry = f"files/{index+1:03d}_{root.name}/{relative}"
                zf.writestr(entry, content)
                manifest['files'].append({"entry": entry, "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()})
                if buf.tell() > min(int(max_bytes), MAX_ARTIFACT):
                    raise ValueError('Compressed archive exceeds limit')
        zf.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False, indent=2))
    data = buf.getvalue()
    if len(data) > min(int(max_bytes), MAX_ARTIFACT):
        raise ValueError('Compressed archive exceeds limit')
    with zipfile.ZipFile(io.BytesIO(data)) as check:
        if check.testzip():
            raise ValueError('Archive CRC error')
    return {"ok": True, "fileCount": len(manifest['files']), **ARTIFACTS.put(data, zip_name, 'application/zip')}


def execute_zip(act):
    import hashlib
    path = pathlib.Path(str(act.get('path', '')))
    expected = str(act.get('sha256', '')).lower()
    if len(expected) != 64 or path.stat().st_size > MAX_ARTIFACT:
        raise ValueError('exec_zip requires a SHA-256 and an archive <=24 MiB')
    raw_archive = path.read_bytes()
    if hashlib.sha256(raw_archive).hexdigest() != expected:
        raise ValueError('Command archive SHA-256 mismatch')
    entries = validate_zip(raw_archive)
    if 'commands.json' not in entries:
        raise ValueError('Missing commands.json')
    obj = json.loads(entries['commands.json'].decode('utf-8-sig'))
    if obj.get('schema') != 'gnfl.commands/1':
        raise ValueError('Unsupported command archive schema')
    actions = obj.get('actions')
    if not isinstance(actions, list) or not 1 <= len(actions) <= 100:
        raise ValueError('Expected 1..100 archive actions')
    allowed = {'read_file', 'write_file', 'patch_file', 'file_exists', 'list_dir', 'powershell', 'pack_zip', 'capture_screen', 'list_monitors'}
    prepared = []
    # Validate every reference BEFORE any action can mutate the machine.
    for raw in actions:
        if not isinstance(raw, dict) or raw.get('action') not in allowed:
            raise ValueError('Unsupported/nested archive action')
        a = dict(raw)
        ref = a.pop('contentEntry', None)
        digest = a.pop('contentSha256', None)
        if ref is not None:
            if a['action'] != 'write_file' or ref not in entries or 'content' in a:
                raise ValueError('Invalid contentEntry')
            if not isinstance(digest, str) or hashlib.sha256(entries[ref]).hexdigest() != digest.lower():
                raise ValueError('Content checksum mismatch')
            a['content'] = entries[ref].decode('utf-8-sig')
        prepared.append(a)
    results = []
    for index, a in enumerate(prepared, 1):
        try:
            result = execute_action(a)
        except Exception as e:
            result = {'ok': False, 'error': str(e)}
        results.append({'step': index, 'action': a['action'], 'ok': bool(result.get('ok')), 'result': result})
        if not result.get('ok'):
            break
    report = {'schema': 'gnfl.results/1', 'ok': len(results) == len(prepared) and all(r['ok'] for r in results),
              'executed': len(results), 'batchCount': len(prepared), 'results': results}
    buf = io.BytesIO()
    try:
        produced = sorted(set(walk_artifacts(results)))
        total = 0
        bundled = []
        with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
            for aid in produced:
                metadata = json.loads((ARTIFACTS.root / (aid + '.json')).read_text('utf-8'))
                blob = (ARTIFACTS.root / (aid + '.bin')).read_bytes()
                total += len(blob)
                if total > MAX_EXPANDED:
                    raise ValueError('Combined command output exceeds archive limit')
                entry = f"artifacts/{aid}/{metadata['fileName']}"
                zf.writestr(entry, blob)
                bundled.append({**metadata, 'entry': entry})
                if buf.tell() > MAX_ARTIFACT:
                    raise ValueError('Combined command output ZIP exceeds 24 MiB')
            report['bundledArtifacts'] = bundled
            zf.writestr('results.json', json.dumps(report, ensure_ascii=False, indent=2))
        return {**report, **ARTIFACTS.put(buf.getvalue(), 'command-results.zip', 'application/zip')}
    except Exception as e:
        return {**report, 'ok': False, 'archiveError': str(e), 'error': 'Commands already processed; output packaging failed. Do not replay automatically.'}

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
    atomic_write(p, text.encode("utf-8"))
    return {"ok": True, "path": str(p), "applied": applied, "bytes": p.stat().st_size}

def execute_action(act: dict):
    global CAPTURE_QUEUE
    if not isinstance(act, dict):
        return {"ok": False, "error": "Invalid action object"}
    kind = str(act.get("action", "") or "")
    if kind == "archive_result":
        payload = json.dumps(act.get('data'), ensure_ascii=False, indent=2).encode('utf-8')
        if len(payload) > 2 * 1024 * 1024:
            raise ValueError('Result archive input exceeds 2 MiB')
        return {'ok': True, **ARTIFACTS.put(payload, 'browser-results.json', 'application/json')}
    if kind == "send_file":
        p = pathlib.Path(str(act.get("path", "")))
        if not p.exists() or not p.is_file():
            return {"ok": False, "error": f"File not found: {p}"}
        data = p.read_bytes()
        mime_map = {
            ".py": "text/plain",
            ".js": "text/plain",
            ".mjs": "text/plain",
            ".ts": "text/plain",
            ".json": "application/json",
            ".html": "text/plain",
            ".css": "text/plain",
            ".md": "text/plain",
            ".txt": "text/plain",
            ".log": "text/plain",
            ".csv": "text/csv",
        }
        mime = str(act.get("mime") or mime_map.get(p.suffix.lower(), "application/octet-stream"))
        return {
            "ok": True,
            "path": str(p.resolve()),
            "bytes": len(data),
            **ARTIFACTS.put(data, p.name, mime),
        }
    if kind == "exec_zip":
        return execute_zip(act)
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
            atomic_write(p, content.encode("utf-8"))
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
            if len(CAPTURE_QUEUE) >= 10:
                return {"ok": False, "error": "Capture queue is full; deliver pending captures first"}
            CAPTURE_QUEUE.append({
                "id": cap_id,
                "monitor": res["monitor"],
                "width": res["width"],
                "height": res["height"],
                "bytes": res.get("bytes", 0),
                "prompt": str(act.get("prompt") or "현재 PC 전체 화면 캡처입니다. 확인해 주세요."),
                **{k: res[k] for k in ("artifactId", "fileName", "mime", "sha256")},
            })
            atomic_write(CAPTURE_QUEUE_PATH, json.dumps(CAPTURE_QUEUE).encode("utf-8"))
        return {"ok": True, "queued": True, "id": cap_id, "monitor": res["monitor"], "bytes": res.get("bytes", 0)}
    if kind == "poll_capture":
        with CAPTURE_LOCK:
            item = dict(CAPTURE_QUEUE[0]) if CAPTURE_QUEUE else None
        return {"ok": True, "hasCapture": item is not None, "capture": item}
    if kind == "ack_capture":
        ack_id = act.get('id')
        with CAPTURE_LOCK:
            before = len(CAPTURE_QUEUE)
            CAPTURE_QUEUE = [c for c in CAPTURE_QUEUE if c['id'] != ack_id]
            atomic_write(CAPTURE_QUEUE_PATH, json.dumps(CAPTURE_QUEUE).encode('utf-8'))
        return {'ok': True, 'cleared': len(CAPTURE_QUEUE) < before}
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
    if kind == "schedule_hot_swap":
        import urllib.request
        from auth import credentials
        st = json.loads((BASE_DIR / "bridge_v5_state.json").read_text(encoding="utf-8"))
        port = int(st.get("port") or 19074)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/hot-swap?whenIdle=1",
            data=b"{}",
            method="POST",
            headers={
                "Authorization": "Bearer " + credentials()["token"],
                "Content-Type": "application/json",
                "X-GNFL-Client": "ext-v5",
                "X-GNFL-Owner": "worker-self-swap",
            },
        )
        with opener.open(req, timeout=5) as r:
            return json.loads(r.read().decode("utf-8", errors="replace"))
    return {"ok": False, "error": f"Unknown action: {kind}"}

if __name__ == "__main__":
    from runtime import serve
    serve(execute_action, lambda: dict(ACTIVE_TASK) if ACTIVE_TASK else None, _set_active_task)
