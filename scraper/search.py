"""Search orchestration: tiered extraction + self-healing rules + verify pass."""
from __future__ import annotations

import logging
from typing import Any, Optional

from selectolax.parser import HTMLParser

from . import cache, config, extract, rules
from .browser import manager
from .schema import Product, SearchRequest
from .stores import StoreAdapter, resolve
from .util import clean_html_hash, layout_fingerprint

log = logging.getLogger("scraper.search")


def _container_html(html: str, css: str) -> str:
    if not html:
        return ""
    tree = HTMLParser(html)
    node = tree.css_first(css) if css else None
    return (node.html if node else None) or (tree.body.html if tree.body else html)


def _canon(url: Optional[str]) -> str:
    return (url or "").split("?")[0]


def _backfill(primary: list[dict[str, Any]], extra: list[dict[str, Any]]) -> None:
    """Field-delta: fill fields missing in `primary` from `extra`, matched by URL."""
    index = {_canon(r.get("url")): r for r in primary if r.get("url")}
    for r in extra:
        tgt = index.get(_canon(r.get("url")))
        if not tgt:
            continue
        for k, v in r.items():
            if v not in (None, "", []) and tgt.get(k) in (None, "", []):
                tgt[k] = v


async def _extract_page(
    adapter: StoreAdapter, html: str, base_url: str, tier0: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """Run the tier ladder for one rendered page. Deterministic-first, LLM-last."""
    html_hash = clean_html_hash(html) if html else ""
    if html_hash:
        cached = cache.get_extract(html_hash)
        if cached is not None:
            return cached

    container = _container_html(html, adapter.results_container_css)

    # Priority-ordered candidate sets.
    candidates: list[list[dict[str, Any]]] = []
    if tier0:
        candidates.append(tier0)
    jsonld = extract.extruct_products(html, base_url, adapter.name) if html else []
    if jsonld:
        candidates.append(jsonld)

    # Tier-2a: cached selector rule replay (no LLM)
    fp = layout_fingerprint(container) if container else ""
    rule = rules.get_rule(adapter.name, fp) if fp else None
    if rule:
        applied = rules.apply_rule(container, rule, adapter.name, base_url)
        if applied and rules.null_rate(applied) <= 0.5:
            candidates.append(applied)
        else:
            rule = None  # rotted -> force re-synth below

    # Tier-2b: LLM only if deterministic tiers were thin
    best_count = max((len(c) for c in candidates), default=0)
    if best_count < 3:
        if rule is None and fp:
            new_rule = await extract.synthesize_rule(adapter.name, container, adapter.card_css_hints)
            if new_rule:
                rules.save_rule(adapter.name, fp, new_rule)
                candidates.append(rules.apply_rule(container, new_rule, adapter.name, base_url))
        if max((len(c) for c in candidates), default=0) < 3:
            card_css = adapter.card_css_hints[0] if adapter.card_css_hints else ""
            llm_recs = await extract.llm_extract_cards(adapter.name, container, card_css)
            if llm_recs:
                candidates.append(llm_recs)

    if not candidates:
        return []
    primary = max(candidates, key=len)  # richest set wins as the base
    for extra in candidates:
        if extra is not primary:
            _backfill(primary, extra)

    if html_hash:
        cache.put_extract(html_hash, primary)
    return primary


async def run_search(req: SearchRequest) -> tuple[list[Product], list[str]]:
    adapters = resolve(req.stores, req.store)
    store_names = [a.name for a in adapters]
    all_records: list[dict[str, Any]] = []

    for adapter in adapters:
        cache_key = f"{adapter.name}|{req.query}|asc|{req.max_pages}"
        cached = cache.get_results(cache_key)
        if cached is not None:
            all_records.extend(cached)
            continue
        store_records: list[dict[str, Any]] = []
        for page_no in range(1, req.max_pages + 1):
            fetched = await manager.fetch(adapter, req.query, adapter.sort_asc, page_no)
            recs = await _extract_page(adapter, fetched.get("html", ""), fetched.get("url", ""), fetched.get("tier0", []))
            if not recs:
                break  # no results on this page -> stop paginating this store
            store_records.extend(recs)
        cache.put_results(cache_key, store_records)
        all_records.extend(store_records)

    products = extract.normalize(all_records, store_names[0] if store_names else "")

    # price filter
    if req.min_price_brl:
        products = [p for p in products if p.price_brl is None or p.price_brl >= req.min_price_brl]
    if req.max_price_brl:
        products = [p for p in products if p.price_brl is None or p.price_brl <= req.max_price_brl]

    products.sort(key=lambda p: (p.price_brl is None, p.price_brl or 0.0))

    if req.verify and req.verify_top_n:
        from .verify import verify_products

        await verify_products(products[: req.verify_top_n])
        products.sort(key=lambda p: (p.price_brl is None, p.price_brl or 0.0))

    return products, store_names
