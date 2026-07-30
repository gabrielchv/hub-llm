"""Tiered, deterministic-first extraction. LLM is the exception path.

Order per page (cheapest first):
  Tier-0  embedded JSON / internal XHR  -> parsed in stores.py, zero tokens
  Tier-1  extruct JSON-LD / microdata   -> zero tokens
  Tier-2a cached selector rule replay   -> zero tokens (rules.apply_rule)
  Tier-2b LLM: synthesize a rule (cache it) or extract directly  -> tokens only here
"""
from __future__ import annotations

import json
import logging
from typing import Any, Optional

import extruct
from selectolax.parser import HTMLParser

from . import config, rules
from .schema import Product
from .util import parse_brl

log = logging.getLogger("scraper.extract")

_client = None


def _get_client():
    global _client
    if _client is None:
        if not config.LLM_API_KEY:
            return None
        from openai import AsyncOpenAI

        _client = AsyncOpenAI(api_key=config.LLM_API_KEY, base_url=config.LLM_BASE_URL)
    return _client


# ---------------------------------------------------------------- Tier 1: JSON-LD

def extruct_products(html: str, base_url: str, store: str) -> list[dict[str, Any]]:
    """Pull schema.org Product nodes from JSON-LD / microdata. No LLM."""
    try:
        data = extruct.extract(html, base_url=base_url, syntaxes=["json-ld", "microdata"], uniform=True)
    except Exception:  # extruct is best-effort; never fail the request over it
        return []
    out: list[dict[str, Any]] = []
    for node in (data.get("json-ld") or []) + (data.get("microdata") or []):
        t = node.get("@type", "")
        t = t if isinstance(t, str) else " ".join(x for x in t if isinstance(x, str))
        if "Product" not in t:
            continue
        offers = node.get("offers") or {}
        if isinstance(offers, list):
            offers = offers[0] if offers else {}
        agg = node.get("aggregateRating") or {}
        out.append(
            {
                "store": store,
                "title": node.get("name"),
                "price_brl": parse_brl(str(offers.get("price"))) if offers.get("price") is not None else None,
                "url": node.get("url") or offers.get("url"),
                "image": node.get("image") if isinstance(node.get("image"), str) else None,
                "rating": parse_brl(str(agg.get("ratingValue"))) if agg.get("ratingValue") else None,
                "reviews_count": _to_int(agg.get("reviewCount") or agg.get("ratingCount")),
                "in_stock": _availability(offers.get("availability")),
                "tier": "jsonld",
            }
        )
    return out


def _to_int(v: Any) -> Optional[int]:
    if v is None:
        return None
    try:
        return int("".join(c for c in str(v) if c.isdigit()) or "0") or None
    except ValueError:
        return None


def _availability(v: Any) -> Optional[bool]:
    if not v:
        return None
    return "InStock" in str(v)


# ------------------------------------------------- Tier 2b: LLM (rule synth / direct)

_SCHEMA_EXAMPLE = (
    '{"products":[{"title":"Fone XYZ","price_brl":129.90,"original_price_brl":199.90,'
    '"url":"https://...","seller":"LojaX","rating":4.5,"reviews_count":230,'
    '"in_stock":true,"shipping_sp":"Frete grátis","image":"https://..."}]}'
)

_EXTRACT_SYSTEM = (
    "You extract e-commerce products from Brazilian store page text and return JSON only. "
    "Return an object {\"products\": [...]}. Each product has keys: title, price_brl, "
    "original_price_brl, url, seller, rating, reviews_count, in_stock, shipping_sp, image. "
    "Prices are numbers with no currency symbol (BRL). Use null for anything absent. "
    "Do not invent data. Example json: " + _SCHEMA_EXAMPLE
)


async def _llm_json(system: str, user: str) -> Optional[dict[str, Any]]:
    client = _get_client()
    if client is None:
        return None
    for attempt in range(2):
        try:
            resp = await client.chat.completions.create(
                model=config.LLM_MODEL,
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                response_format={"type": "json_object"},
                temperature=0,
                max_tokens=config.LLM_MAX_TOKENS,
            )
            content = resp.choices[0].message.content or ""
            if not content.strip():
                continue  # documented DeepSeek empty-content edge case -> retry once
            return json.loads(content)
        except json.JSONDecodeError:
            continue
        except Exception as e:  # network / API error
            log.warning("LLM call failed (attempt %d): %s", attempt + 1, e)
    return None


def cards_to_markdown(container_html: str, card_css: str, limit: int) -> str:
    """Shrink a results container to compact per-card text (65-90%% fewer tokens)."""
    tree = HTMLParser(container_html)
    for tag in tree.css("script,style,svg,noscript,iframe,link,meta,head,nav,footer,header"):
        tag.decompose()
    cards = tree.css(card_css) if card_css else []
    if not cards:  # fall back to whole container as one blob
        body = tree.body or tree
        return " ".join((body.text() or "").split())[:12000]
    blocks: list[str] = []
    for i, card in enumerate(cards[:limit]):
        txt = " ".join((card.text() or "").split())
        a = card.css_first("a")
        href = (a.attributes.get("href", "") if a else "") or ""
        img = card.css_first("img")
        src = (img.attributes.get("src", "") if img else "") or ""
        blocks.append(f"### CARD {i}\n{txt}\nURL: {href}\nIMG: {src}")
    return "\n\n".join(blocks)


async def llm_extract_cards(store: str, container_html: str, card_css: str) -> list[dict[str, Any]]:
    md = cards_to_markdown(container_html, card_css, config.LLM_CARD_BATCH)
    if not md.strip():
        return []
    data = await _llm_json(_EXTRACT_SYSTEM, f"Store: {store}\n\n{md}")
    if not data:
        return []
    recs = data.get("products") or []
    for r in recs:
        r["store"] = store
        r["tier"] = "llm"
        r["price_brl"] = parse_brl(str(r.get("price_brl"))) if r.get("price_brl") is not None else None
        r["original_price_brl"] = (
            parse_brl(str(r.get("original_price_brl"))) if r.get("original_price_brl") is not None else None
        )
    return recs


_RULE_SYSTEM = (
    "You write reusable CSS-selector extraction rules for e-commerce search-result pages. "
    "Given the HTML of ONE product card, output JSON only: "
    '{"card":"<css for the repeating card element>","fields":{'
    '"title":{"css":"<css relative to card>","attr":null},'
    '"price_brl":{"css":"...","attr":null},'
    '"original_price_brl":{"css":"...","attr":null},'
    '"url":{"css":"a","attr":"href"},'
    '"image":{"css":"img","attr":"src"},'
    '"seller":{"css":"...","attr":null},'
    '"rating":{"css":"...","attr":null},'
    '"reviews_count":{"css":"...","attr":null}}}. '
    "attr null means take the element text. Omit a field if it is not present. "
    "Selectors must be stable (prefer data-* / semantic tags over hashed classes). json only."
)


async def synthesize_rule(
    store: str, container_html: str, card_css_hints: list[str]
) -> Optional[dict[str, Any]]:
    """Ask the LLM to author a selector rule from a sample card. Validated before caching."""
    tree = HTMLParser(container_html)
    sample = None
    for hint in card_css_hints:
        node = tree.css_first(hint)
        if node is not None:
            sample = node.html
            break
    if sample is None:
        return None
    sample = sample[:6000]
    data = await _llm_json(_RULE_SYSTEM, f"Store: {store}\nCard HTML:\n{sample}")
    if not data or not data.get("card"):
        return None
    # Validate: applying it must yield a low null-rate.
    applied = rules.apply_rule(container_html, data, store)
    if rules.null_rate(applied) > 0.5:
        return None
    return data


# ------------------------------------------------------------------- normalization

def normalize(records: list[dict[str, Any]], store: str) -> list[Product]:
    seen: set[str] = set()
    out: list[Product] = []
    for r in records:
        r.setdefault("store", store)
        if not r.get("title"):
            continue
        # price regex is authoritative even if a prior tier set a value
        if isinstance(r.get("price_brl"), str):
            r["price_brl"] = parse_brl(r["price_brl"])
        url = (r.get("url") or "").split("?")[0]
        key = url or f"{r['title'][:60].lower()}|{r.get('price_brl')}"
        if key in seen:
            continue
        seen.add(key)
        try:
            out.append(Product(**{k: v for k, v in r.items() if k in Product.model_fields}))
        except Exception as e:
            log.debug("skip malformed record: %s", e)
    return out
