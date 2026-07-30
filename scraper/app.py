"""FastAPI entrypoint. Doubles as an Open WebUI OpenAPI tool server.

Endpoints have clean, well-described schemas so DeepSeek V4-flash can pick the right tool
(the documented tool-calling reliability risk is mitigated by keeping schemas sharp + chats
short/low-temp).
"""
from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI

from .browser import manager
from .schema import ProductRequest, SearchRequest, SearchResponse
from .search import run_search
from .stores import REGISTRY

logging.basicConfig(level=os.getenv("SCRAPER_LOG_LEVEL", "INFO"))
log = logging.getLogger("scraper.app")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await manager.start()
    log.info("scraper up — stores: %s", ", ".join(REGISTRY))
    yield
    await manager.close()


app = FastAPI(
    title="BR Product Scraper",
    version="0.1.0",
    description="Precise Brazilian e-commerce product search via a logged-in stealth browser.",
    lifespan=lifespan,
)


@app.get("/health")
async def health() -> dict:
    return {"status": "ok", "stores": list(REGISTRY.keys())}


@app.post("/search", response_model=SearchResponse, operation_id="search_products")
async def search(req: SearchRequest) -> SearchResponse:
    """Search Brazilian stores for a product and return real listings sorted by price.

    Renders each store's search page in a logged-in browser, extracts structured products
    (title, price in BRL, seller, rating, stock, shipping) and real buy links. Takes its
    time for precision — not instant.
    """
    products, stores = await run_search(req)
    note = (
        "Preços e links reais, ordenados do menor preço. Confira frete para SP e estoque no site."
        if products
        else "Nenhum resultado — verifique o login das lojas ou tente outros termos."
    )
    return SearchResponse(query=req.query, stores=stores, total=len(products), results=products, note=note)


@app.post("/product", operation_id="fetch_product")
async def product(req: ProductRequest) -> dict:
    """Render one product/URL page in the logged-in browser; return cleaned readable text."""
    fetched = await manager.fetch_product(req.url, req.store)
    html = fetched.get("html", "")
    text = ""
    if html:
        from selectolax.parser import HTMLParser

        tree = HTMLParser(html)
        for tag in tree.css("script,style,svg,noscript,iframe,nav,footer,header,aside"):
            tag.decompose()
        main = tree.css_first("main") or tree.css_first("article") or tree.body or tree
        text = " ".join((main.text() or "").split())[:12000]
    return {
        "url": fetched.get("url", req.url),
        "text": text,
        "html_len": len(html),
        "error": fetched.get("error"),
    }
