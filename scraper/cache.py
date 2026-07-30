"""On-disk JSON caches: search results (short TTL) + extraction-by-HTML-hash.

Time is injected by callers (never call time.time() implicitly in tests); here we use
time.monotonic-free wall clock via time.time() since these are real TTLs.
"""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Optional

from . import config

_RESULTS = Path(config.CACHE_DIR) / "results"
_EXTRACTS = Path(config.CACHE_DIR) / "extracts"


def _ensure() -> None:
    _RESULTS.mkdir(parents=True, exist_ok=True)
    _EXTRACTS.mkdir(parents=True, exist_ok=True)


def _key_path(base: Path, key: str) -> Path:
    import hashlib

    h = hashlib.sha256(key.encode("utf-8", "ignore")).hexdigest()[:32]
    return base / f"{h}.json"


def get_results(key: str, ttl_s: int | None = None) -> Optional[list[dict[str, Any]]]:
    _ensure()
    ttl = config.RESULT_TTL_S if ttl_s is None else ttl_s
    p = _key_path(_RESULTS, key)
    if not p.exists():
        return None
    try:
        blob = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    if time.time() - blob.get("ts", 0) > ttl:
        return None
    return blob.get("results")


def put_results(key: str, results: list[dict[str, Any]]) -> None:
    _ensure()
    p = _key_path(_RESULTS, key)
    p.write_text(json.dumps({"ts": time.time(), "results": results}, ensure_ascii=False), encoding="utf-8")


def get_extract(html_hash: str) -> Optional[list[dict[str, Any]]]:
    _ensure()
    p = _key_path(_EXTRACTS, html_hash)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8")).get("products")
    except (json.JSONDecodeError, OSError):
        return None


def put_extract(html_hash: str, products: list[dict[str, Any]]) -> None:
    _ensure()
    p = _key_path(_EXTRACTS, html_hash)
    p.write_text(json.dumps({"products": products}, ensure_ascii=False), encoding="utf-8")
