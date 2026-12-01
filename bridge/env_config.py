"""Centralized environment & .env configuration loader with backward-compatible defaults."""
import os
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent
PROJECT_DIR = BRIDGE_DIR.parent


def _load_dotenv():
    for env_path in (PROJECT_DIR / ".env", BRIDGE_DIR / ".env"):
        if not env_path.is_file():
            continue
        try:
            for raw in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
        except Exception:
            pass


_load_dotenv()


def env_str(key: str, default: str) -> str:
    val = os.environ.get(key, "").strip()
    return val if val else default


def env_int(key: str, default: int) -> int:
    val = os.environ.get(key, "").strip()
    try:
        return int(val) if val else default
    except ValueError:
        return default


APP_VERSION = (PROJECT_DIR / "VERSION").read_text(encoding="utf-8").strip() if (PROJECT_DIR / "VERSION").is_file() else "2.8.0"
HOST = env_str("AI_AGENT_HOST", "127.0.0.1")
BRIDGE_PORT = env_int("AI_AGENT_BRIDGE_PORT", 18961)
COMPANION_PORT = env_int("AI_AGENT_COMPANION_PORT", 18962)
SCHOOL_AI_PORT = env_int("AI_AGENT_SCHOOL_PORT", 18765)
OLLAMA_API_BASE = env_str("OLLAMA_API_BASE", "http://127.0.0.1:11434").rstrip("/")
VISION_MODEL = env_str("AI_AGENT_VISION_MODEL", "qwen2.5vl:3b")
CODER_MODEL = env_str("AI_AGENT_CODER_MODEL", "qwen2.5-coder:7b")
WHISPER_MODEL = env_str("AI_AGENT_WHISPER_MODEL", "large-v3-turbo")
TTS_VOICE = env_str("AI_AGENT_TTS_VOICE", "ko-KR-SunHiNeural")
CLOUD_SYNC_INTERVAL = env_int("AI_AGENT_CLOUD_SYNC_INTERVAL", 900)
HYGIENE_INTERVAL = env_int("AI_AGENT_HYGIENE_INTERVAL", 21600)


def default_vault_dir() -> Path:
    override = os.environ.get("AI_AGENT_VAULT_DIR", "").strip()
    if override:
        return Path(override)
    if Path("E:/").exists():
        return Path(r"E:\AI_Memory_Vault")
    if (PROJECT_DIR / "vault").is_dir():
        return PROJECT_DIR / "vault"
    return BRIDGE_DIR / "vault"


def default_workspace_dir() -> Path:
    override = os.environ.get("AI_AGENT_WORKSPACE_DIR", "").strip()
    if override:
        return Path(override)
    if Path("E:/").exists():
        return Path(r"E:\AI_Work")
    return PROJECT_DIR / "workspace"


def default_model_dir(workspace_root: Path) -> Path:
    override = os.environ.get("AI_AGENT_MODEL_DIR", "").strip()
    if override:
        return Path(override)
    if Path("E:/").exists():
        return Path(r"E:\AI_Models")
    return workspace_root / "ai_models"


def default_multimodal_dir(workspace_root: Path) -> Path:
    override = os.environ.get("AI_AGENT_MULTIMODAL_DIR", "").strip()
    if override:
        return Path(override)
    if Path("E:/").exists():
        return Path(r"E:\AI_Multimodal_Cache")
    if Path("D:/").exists():
        return Path(r"D:\AI_Multimodal_Cache")
    return workspace_root / "multimodal_cache"
