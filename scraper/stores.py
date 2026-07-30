"""Per-store adapters.

⚠️ Every selector / sort token / JSON path below is from 2025-26 research and is
UNVERIFIED against the live DOM (research §7). Confirm each in the real logged-in Chromium
via DevTools and correct here. The tiered extraction + self-healing rule cache exist precisely
so an outdated selector degrades gracefully instead of returning nothing.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import quote, quote_plus

from selectolax.parser import HTMLParser

from .util import parse_brl


@dataclass
class PageCtx:
    query: str
    base_url: str
    html: str
    page: Any  # patchright Page (for tier-0 that needs page.request / evaluate)


Tier0 = Callable[[PageCtx], Awaitable[list[dict[str, Any]]]]


@dataclass
class StoreAdapter:
    name: str
    search_url: Callable[[str, str, int], str]
    results_container_css: str
    card_css_hints: list[str]
    wait_selector: str = "body"
    needs_login: bool = True
    scroll: bool = False  # infinite-scroll stores need scripted scrolling
    sort_asc: str = ""
    tier0: Optional[Tier0] = None
    notes: str = ""


# ----------------------------------------------------------- generic embedded JSON

def _embedded_json_blobs(html: str) -> list[Any]:
    """Extract __NEXT_DATA__, window.runParams, and inline `window.X = {...}` JSON blobs."""
    blobs: list[Any] = []
    tree = HTMLParser(html)
    nd = tree.css_first('script#__NEXT_DATA__')
    if nd is not None and nd.text():
        try:
            blobs.append(json.loads(nd.text()))
        except json.JSONDecodeError:
            pass
    for m in re.finditer(r"window\.runParams\s*=\s*(\{.*?\});", html, re.S):
        try:
            blobs.append(json.loads(m.group(1)))
        except json.JSONDecodeError:
            pass
    return blobs


_NAME_KEYS = ("title", "name", "productName", "product_name")
_PRICE_KEYS = ("price_brl", "salePrice", "sellingPrice", "price", "priceValue", "bestPrice")
_URL_KEYS = ("permalink", "url", "link", "detailUrl", "productUrl")
_IMG_KEYS = ("thumbnail", "image", "imageUrl", "picture", "img")


def _first(d: dict, keys) -> Any:
    for k in keys:
        if k in d and d[k] not in (None, "", []):
            return d[k]
    return None


def deep_find_products(obj: Any, store: str, _depth: int = 0) -> list[dict[str, Any]]:
    """Heuristically harvest product-shaped dicts from any embedded JSON.

    Product-shaped = has a name-ish key AND a price-ish key. Path-agnostic on purpose:
    __NEXT_DATA__ / runParams / internal-API shapes all vary and are unverified.
    """
    found: list[dict[str, Any]] = []
    if _depth > 8:
        return found
    if isinstance(obj, dict):
        name = _first(obj, _NAME_KEYS)
        price = _first(obj, _PRICE_KEYS)
        if isinstance(name, str) and price not in (None, ""):
            found.append(
                {
                    "store": store,
                    "title": name,
                    "price_brl": parse_brl(str(price)),
                    "url": _first(obj, _URL_KEYS),
                    "image": _first(obj, _IMG_KEYS),
                    "seller": obj.get("seller") if isinstance(obj.get("seller"), str) else None,
                    "tier": "json",
                }
            )
        for v in obj.values():
            found.extend(deep_find_products(v, store, _depth + 1))
    elif isinstance(obj, list):
        for v in obj:
            found.extend(deep_find_products(v, store, _depth + 1))
    return found


async def _tier0_embedded(ctx: PageCtx, store: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for blob in _embedded_json_blobs(ctx.html):
        out.extend(deep_find_products(blob, store))
    # dedupe by title+price within tier-0
    seen = set()
    uniq = []
    for r in out:
        k = (r.get("title", "")[:80], r.get("price_brl"))
        if k not in seen:
            seen.add(k)
            uniq.append(r)
    return uniq


# ------------------------------------------------------------------- URL builders

def _ml_url(q: str, sort: str, page: int) -> str:
    slug = quote(re.sub(r"\s+", "-", q.strip()))
    url = f"https://lista.mercadolivre.com.br/{slug}"
    if page > 1:
        url += f"_Desde_{(page - 1) * 50 + 1}"
    if sort:
        url += sort  # e.g. _OrderId_PRICE
    return url


def _amazon_url(q: str, sort: str, page: int) -> str:
    return f"https://www.amazon.com.br/s?k={quote_plus(q)}&s={sort or 'price-asc-rank'}&page={page}"


def _ali_url(q: str, sort: str, page: int) -> str:
    slug = quote(re.sub(r"\s+", "-", q.strip()))
    return f"https://pt.aliexpress.com/w/wholesale-{slug}.html?SortType={sort or 'price_asc'}&page={page}"


def _magalu_url(q: str, sort: str, page: int) -> str:
    return f"https://www.magazineluiza.com.br/busca/{quote(q)}/?page={page}"


def _netshoes_url(q: str, sort: str, page: int) -> str:
    return f"https://www.netshoes.com.br/busca?q={quote_plus(q)}&page={page}"


def _centauro_url(q: str, sort: str, page: int) -> str:
    return f"https://www.centauro.com.br/busca?q={quote_plus(q)}&O={sort or 'OrderByPriceASC'}&page={page}"


def _enjoei_url(q: str, sort: str, page: int) -> str:
    return f"https://www.enjoei.com.br/s?q={quote_plus(q)}&pg={page}"


def _olx_url(q: str, sort: str, page: int) -> str:
    return f"https://www.olx.com.br/brasil?q={quote_plus(q)}&o={page}"


# --------------------------------------------------------------------- registry

REGISTRY: dict[str, StoreAdapter] = {
    "mercadolivre": StoreAdapter(
        name="mercadolivre",
        search_url=_ml_url,
        results_container_css="ol.ui-search-layout, .ui-search-results",
        card_css_hints=["li.ui-search-layout__item", ".poly-card", ".ui-search-result"],
        wait_selector=".ui-search-layout, .poly-card, .ui-search-result",
        sort_asc="_OrderId_PRICE",
        needs_login=True,
        notes="Client-JS. Sort is a PATH segment. Two layouts (legacy + poly) coexist.",
    ),
    "amazon": StoreAdapter(
        name="amazon",
        search_url=_amazon_url,
        results_container_css="div.s-main-slot",
        card_css_hints=['div[data-component-type="s-search-result"]', "div[data-asin]"],
        wait_selector='div[data-component-type="s-search-result"], div.s-main-slot',
        sort_asc="price-asc-rank",
        needs_login=False,  # scrape logged-OUT: account-ban risk is highest here
        notes="Mostly SSR HTML. Highest anti-bot. Logged-out.",
    ),
    "aliexpress": StoreAdapter(
        name="aliexpress",
        search_url=_ali_url,
        results_container_css="body",
        card_css_hints=["a.search-card-item", ".search-item-card-wrapper-gallery"],
        wait_selector="a.search-card-item, .search-item-card-wrapper-gallery",
        sort_asc="price_asc",
        needs_login=True,  # login + BR IP => correct BRL price + freight
        tier0=lambda ctx: _tier0_embedded(ctx, "aliexpress"),
        notes="window.runParams JSON + DOM cards. Alibaba slider anti-bot.",
    ),
    "magalu": StoreAdapter(
        name="magalu",
        search_url=_magalu_url,
        results_container_css='[data-testid="product-list"], main',
        card_css_hints=['[data-testid="product-card-container"]', 'li[data-testid="product-card"]'],
        wait_selector='[data-testid="product-card-container"], main',
        needs_login=False,
        tier0=lambda ctx: _tier0_embedded(ctx, "magalu"),
        notes="Next.js SSR + __NEXT_DATA__ (preferred). Radware Bot Manager.",
    ),
    "netshoes": StoreAdapter(
        name="netshoes",
        search_url=_netshoes_url,
        results_container_css="main, .products",
        card_css_hints=["[data-product-id]", ".product-card", "article"],
        wait_selector="main",
        needs_login=True,
        notes="Custom React (Elastic). No public API; intercept internal /api XHR.",
    ),
    "centauro": StoreAdapter(
        name="centauro",
        search_url=_centauro_url,
        results_container_css=".vtex-search-result-3-x-galleryItem, main",
        card_css_hints=[".vtex-product-summary-2-x-container", ".vtex-search-result-3-x-galleryItem"],
        wait_selector=".vtex-product-summary-2-x-container, main",
        sort_asc="OrderByPriceASC",
        needs_login=True,
        tier0=lambda ctx: _centauro_tier0(ctx),
        notes="VTEX IO SPA. Best: replay Intelligent Search XHR with the browser session.",
    ),
    "enjoei": StoreAdapter(
        name="enjoei",
        search_url=_enjoei_url,
        results_container_css="main",
        card_css_hints=['a[href^="/@"]'],
        wait_selector="main",
        scroll=True,
        needs_login=True,
        notes="Vue CSR empty shell -> must render + scroll. Card = anchor to /@shop/...",
    ),
    "olx": StoreAdapter(
        name="olx",
        search_url=_olx_url,
        results_container_css="main, #ad-list",
        card_css_hints=["[data-ds-component]", 'section[data-testid="ad-card"]', "li"],
        wait_selector="main",
        needs_login=False,
        tier0=lambda ctx: _tier0_embedded(ctx, "olx"),
        notes="Next.js SSR + __NEXT_DATA__ (preferred). DataDome anti-bot.",
    ),
}


async def _centauro_tier0(ctx: PageCtx) -> list[dict[str, Any]]:
    """Replay VTEX Intelligent Search from within the logged-in browser session.

    The public API path is WAF-guarded from outside, but the browser's own cookies/headers
    pass. Uses page.request so it inherits the context session. Path UNVERIFIED — confirm live.
    """
    try:
        api = (
            "https://www.centauro.com.br/api/io/_v/api/intelligent-search/product_search/"
            f"?query={quote_plus(ctx.query)}&sort=price:asc&count=40&page=1&locale=pt-BR"
        )
        resp = await ctx.page.request.get(api, timeout=20000)
        if resp.ok:
            data = await resp.json()
            return deep_find_products(data, "centauro")
    except Exception:
        pass
    # fall back to embedded blobs on the rendered page
    return await _tier0_embedded(ctx, "centauro")


def resolve(names: Optional[list[str]], one: Optional[str]) -> list[StoreAdapter]:
    if one:
        names = [one]
    if not names:
        names = list(REGISTRY.keys())
    return [REGISTRY[n] for n in names if n in REGISTRY]
