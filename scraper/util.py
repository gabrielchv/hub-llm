"""Small deterministic helpers: BRL parsing, fingerprints, pacing."""
from __future__ import annotations

import asyncio
import hashlib
import random
import re
from typing import Optional

from selectolax.parser import HTMLParser

from . import config

_BRL_RE = re.compile(r"(\d{1,3}(?:\.\d{3})*|\d+)(?:,(\d{1,2}))?")


def parse_brl(value: Optional[str]) -> Optional[float]:
    """"R$ 1.299,90" -> 1299.90 ; "89,90" -> 89.90 ; "2.499" -> 2499.0.

    Authoritative for price — never trust the LLM's arithmetic. pt-BR convention:
    dot = thousands separator, comma = decimal.
    """
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    m = _BRL_RE.search(str(value))
    if not m:
        return None
    inteiro = m.group(1).replace(".", "")
    dec = m.group(2) or "00"
    try:
        return float(f"{inteiro}.{dec}")
    except ValueError:
        return None


def clean_html_hash(html: str) -> str:
    """Stable hash of the text content of a page, for the extraction-result cache."""
    tree = HTMLParser(html)
    for tag in tree.css("script,style,svg,noscript,iframe,link,meta"):
        tag.decompose()
    body = tree.body or tree
    text = " ".join((body.text() or "").split())
    return hashlib.sha256(text.encode("utf-8", "ignore")).hexdigest()


def layout_fingerprint(container_html: str) -> str:
    """Hash of the sorted class / data-testid set inside the results container.

    Changes when a store ships a new layout -> invalidates the cached selector rule.
    """
    tree = HTMLParser(container_html)
    tokens: set[str] = set()
    for node in tree.css("*"):
        attrs = node.attributes or {}
        cls = attrs.get("class")
        if cls:
            tokens.update(cls.split())
        for key in ("data-testid", "data-component-type", "data-ds-component"):
            v = attrs.get(key)
            if v:
                tokens.add(f"{key}={v}")
    joined = "|".join(sorted(tokens))
    return hashlib.sha256(joined.encode("utf-8", "ignore")).hexdigest()[:16]


async def human_pause(a: float | None = None, b: float | None = None) -> None:
    """Randomized delay to mimic a human and throttle the 2-core CPU."""
    lo = config.PACE_MIN_S if a is None else a
    hi = config.PACE_MAX_S if b is None else b
    await asyncio.sleep(random.uniform(lo, hi))
