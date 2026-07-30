"""Self-healing selector cache.

The first time a store layout is seen, the LLM synthesizes a reusable per-field
extraction rule (see extract.synthesize_rule). We persist it keyed by
`store + layout_fingerprint` and REPLAY it deterministically with selectolax on every
later page — zero LLM tokens — until the layout drifts (fingerprint change or a spike in
null fields), which triggers one re-synthesis.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Optional
from urllib.parse import urljoin

from selectolax.parser import HTMLParser

from . import config
from .util import parse_brl

_RULES = Path(config.CACHE_DIR) / "rules"

# Fields the rule may target. price fields run through parse_brl.
_PRICE_FIELDS = {"price_brl", "original_price_brl"}
_INT_FIELDS = {"reviews_count"}
_FLOAT_FIELDS = {"rating"}


def _path(store: str, fingerprint: str) -> Path:
    return _RULES / f"{store}__{fingerprint}.json"


def get_rule(store: str, fingerprint: str) -> Optional[dict[str, Any]]:
    p = _path(store, fingerprint)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None


def save_rule(store: str, fingerprint: str, rule: dict[str, Any]) -> None:
    _RULES.mkdir(parents=True, exist_ok=True)
    _path(store, fingerprint).write_text(json.dumps(rule, ensure_ascii=False, indent=2), encoding="utf-8")


def _extract_field(card, spec: dict[str, Any], base_url: str) -> Optional[str]:
    css = spec.get("css")
    node = card.css_first(css) if css else card
    if node is None:
        return None
    attr = spec.get("attr")
    if attr:
        val = (node.attributes or {}).get(attr)
        if val and attr in ("href", "src") and base_url:
            val = urljoin(base_url, val)
        return val
    txt = node.text(strip=True) if node else None
    return txt or None


def apply_rule(
    container_html: str, rule: dict[str, Any], store: str, base_url: str = ""
) -> list[dict[str, Any]]:
    """Run a cached rule against a results-container HTML. Deterministic, no LLM."""
    tree = HTMLParser(container_html)
    card_css = rule.get("card")
    cards = tree.css(card_css) if card_css else []
    out: list[dict[str, Any]] = []
    fields: dict[str, Any] = rule.get("fields", {})
    for card in cards:
        rec: dict[str, Any] = {"store": store, "tier": "rule"}
        for field, spec in fields.items():
            raw = _extract_field(card, spec, base_url)
            if field in _PRICE_FIELDS:
                rec[field] = parse_brl(raw)
            elif field in _INT_FIELDS:
                try:
                    rec[field] = int("".join(c for c in (raw or "") if c.isdigit()) or "0") or None
                except ValueError:
                    rec[field] = None
            elif field in _FLOAT_FIELDS:
                rec[field] = parse_brl(raw)  # tolerant numeric parse
            else:
                rec[field] = raw
        if rec.get("title"):
            out.append(rec)
    return out


def null_rate(records: list[dict[str, Any]]) -> float:
    """Fraction of key fields (title, price_brl, url) that came back empty.

    A spike past ~0.5 means the cached rule has rotted -> re-synthesize.
    """
    if not records:
        return 1.0
    keys = ("title", "price_brl", "url")
    misses = sum(1 for r in records for k in keys if not r.get(k))
    return misses / (len(records) * len(keys))
