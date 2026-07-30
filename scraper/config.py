"""Runtime configuration, read from environment (see .env)."""
from __future__ import annotations

import os


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, str(default)))
    except ValueError:
        return default


def _float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, str(default)))
    except ValueError:
        return default


# --- LLM (DeepSeek, OpenAI-compatible) ---
# Reuse the same key/base the rest of the stack already uses.
LLM_API_KEY = os.getenv("OPENAI_API_KEY", "")
LLM_BASE_URL = os.getenv("OPENAI_API_BASE_URL", "https://api.deepseek.com/v1")
LLM_MODEL = os.getenv("SCRAPER_LLM_MODEL", "deepseek-v4-flash")

# --- Paths ---
PROFILE_DIR = os.getenv("SCRAPER_PROFILE_DIR", "/data/profiles")
CACHE_DIR = os.getenv("SCRAPER_CACHE_DIR", "/data/cache")

# --- Browser ---
CHROME_CHANNEL = os.getenv("SCRAPER_CHROME_CHANNEL", "chrome")
# Idle seconds before an open persistent context is closed to free RAM.
CONTEXT_IDLE_CLOSE_S = _int("SCRAPER_CONTEXT_IDLE_CLOSE_S", 120)

# --- Human pacing (anti-ban; also throttles CPU) ---
PACE_MIN_S = _float("SCRAPER_PACE_MIN_S", 2.0)
PACE_MAX_S = _float("SCRAPER_PACE_MAX_S", 8.0)
NAV_TIMEOUT_MS = _int("SCRAPER_NAV_TIMEOUT_MS", 45000)

# --- Caching ---
RESULT_TTL_S = _int("SCRAPER_RESULT_TTL_S", 2400)  # 40 min

# --- Extraction ---
LLM_CARD_BATCH = _int("SCRAPER_LLM_CARD_BATCH", 40)
LLM_MAX_TOKENS = _int("SCRAPER_LLM_MAX_TOKENS", 8000)
