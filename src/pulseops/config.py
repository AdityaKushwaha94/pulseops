"""Environment-backed application settings."""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()


def env_bool(name: str, default: bool = False) -> bool:
    value = os.getenv(name)
    return default if value is None else value.strip().lower() in {"1", "true", "yes", "on"}


DB_PATH = Path(os.getenv("PULSEOPS_DB", "pulseops.db"))
HOST = os.getenv("PULSEOPS_HOST", "0.0.0.0")
PORT = int(os.getenv("PULSEOPS_PORT", "8000"))
DEMO_ENABLED = env_bool("PULSEOPS_DEMO", True)
AI_ENABLED = env_bool("PULSEOPS_AI_ENABLED", False)
OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
OPENAI_MODEL = os.getenv("OPENAI_MODEL", "gpt-6.2-astra")
OPENAI_TIMEOUT_SECONDS = float(os.getenv("OPENAI_TIMEOUT_SECONDS", "20"))
ADMIN_TOKEN = os.getenv("PULSEOPS_ADMIN_TOKEN", "").strip()
WEB_DIR = Path(__file__).parent / "web"
DEFAULT_THRESHOLDS = {"cpu": 85, "memory": 90, "disk": 90}


def validate_security_config() -> None:
    """Fail closed if the manager API has no strong administrator credential."""
    if len(ADMIN_TOKEN) < 32:
        raise RuntimeError(
            "PULSEOPS_ADMIN_TOKEN must contain at least 32 characters. "
            "Generate one with `python -c \"import secrets; print(secrets.token_urlsafe(48))\"` "
            "and store it in the environment or a secret manager."
        )
