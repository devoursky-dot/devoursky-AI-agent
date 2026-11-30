META = {
    "name": "system_health",
    "description": "C:/E: 디스크 여유 공간, 브릿지 로그 크기, Ollama 실행 상태 및 모델 목록을 점검합니다.",
    "params": {}
}

def run(params):
    import json, pathlib, shutil, urllib.request
    disks = {}
    for drive in ("C:/", "E:/"):
        p = pathlib.Path(drive)
        if p.exists():
            u = shutil.disk_usage(p)
            disks[drive] = {
                "totalGB": round(u.total / (1024**3), 1),
                "freeGB": round(u.free / (1024**3), 1)
            }
    log_path = pathlib.Path(r"C:\AI-agent\bridge\logs\local_bridge.py.log")
    log_kb = round(log_path.stat().st_size / 1024, 1) if log_path.is_file() else 0
    ollama_models = None
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=2) as r:
            data = json.loads(r.read().decode("utf-8"))
            ollama_models = [m.get("name") for m in data.get("models", []) if m.get("name")]
    except Exception:
        ollama_models = None
    return {
        "disks": disks,
        "bridgeLogKB": log_kb,
        "ollamaRunning": ollama_models is not None,
        "ollamaModels": ollama_models or []
    }
