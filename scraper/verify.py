"""Live verify pass: re-open the top-N product pages and confirm price/stock/seller.

Always runs live (overrides any cached price for the shortlist) — this is the precision the
"take its time" requirement buys. Uses JSON-LD first, regex price fallback.
"""
from __future__ import annotations

import logging
import re
from typing import Optional

from . import extract
from .browser import manager
from .schema import Product
from .util import parse_brl

log = logging.getLogger("scraper.verify")

_PRICE_NEAR = re.compile(r"R\$\s*[\d\.\,]+")


async def verify_products(products: list[Product]) -> None:
    for p in products:
        if not p.url:
            continue
        try:
            fetched = await manager.fetch_product(p.url, p.store)
        except Exception as e:
            log.warning("verify fetch failed %s: %s", p.url, e)
            continue
        html = fetched.get("html", "")
        if not html:
            continue
        jsonld = extract.extruct_products(html, fetched.get("url", p.url), p.store)
        if jsonld:
            best = jsonld[0]
            if best.get("price_brl") is not None:
                p.price_brl = best["price_brl"]
            if best.get("in_stock") is not None:
                p.in_stock = best["in_stock"]
            if best.get("seller"):
                p.seller = best["seller"]
        else:
            m = _PRICE_NEAR.search(html)
            if m:
                val = parse_brl(m.group(0))
                if val is not None:
                    p.price_brl = val
        p.verified = True
