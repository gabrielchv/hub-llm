"""
title: Product Deep Dive
author: OpenWebUI Powerhouse
version: 0.3.0
description: Análise profunda de produtos com links reais — specs, reviews, reclamações, durabilidade e comparação.
"""

import json
import logging
from typing import Optional
from pydantic import BaseModel, Field
from fastapi import Request

log = logging.getLogger(__name__)

SEARXNG_BASE = "http://host.docker.internal:8080"


class Tools:
    class Valves(BaseModel):
        GOOGLE_CSE_API_KEY: str = Field(default="", description="Google CSE API key (free, 100 queries/day)")
        GOOGLE_CSE_CX: str = Field(default="", description="Google CSE Engine ID")

    def __init__(self):
        self.valves = self.Valves()

    async def _search(self, query: str) -> list[dict]:
        import aiohttp

        # Try Google CSE first if configured
        if self.valves.GOOGLE_CSE_API_KEY and self.valves.GOOGLE_CSE_CX:
            params = {"key": self.valves.GOOGLE_CSE_API_KEY, "cx": self.valves.GOOGLE_CSE_CX, "q": query, "lr": "lang_pt", "num": 5}
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
                    async with session.get("https://www.googleapis.com/customsearch/v1", params=params) as resp:
                        if resp.status == 200:
                            data = await resp.json()
                            return [{"title": i["title"], "url": i["link"], "content": i.get("snippet", "")} for i in data.get("items", [])]
            except Exception:
                pass

        # Fallback: SearXNG
        params = {"q": query, "format": "json", "language": "pt-BR"}
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=20)) as session:
                async with session.get(f"{SEARXNG_BASE}/search", params=params, headers={"User-Agent": "OpenWebUI/1.0"}) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        return data.get("results", [])
        except Exception:
            pass
        return []

    async def _fetch_text(self, url: str, max_chars: int = 4000) -> str:
        import re, aiohttp
        from bs4 import BeautifulSoup
        headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15)) as session:
                async with session.get(url, headers=headers, ssl=True, allow_redirects=True) as resp:
                    if resp.status != 200:
                        return ""
                    html = await resp.text()
                    soup = BeautifulSoup(html, "html.parser")
                    for tag in soup(["script", "style", "nav", "footer", "header", "aside", "noscript"]):
                        tag.decompose()
                    main = soup.find("main") or soup.find("article") or soup.find("body") or soup
                    text = main.get_text(separator="\n", strip=True)
                    text = re.sub(r"\n{3,}", "\n\n", text)
                    return text[:max_chars]
        except Exception:
            return ""

    async def analyze_product(
        self,
        product_name: str,
        price_range: str = "",
        __request__: Request = None,
        __user__: dict = {},
    ) -> str:
        """
        Análise completa de um produto: busca reviews, reclamações, durabilidade e alternativas.
        Retorna links reais para cada fonte encontrada.

        :param product_name: Nome completo incluindo marca e modelo.
        :param price_range: Faixa de preço opcional (ex: 'até R$ 5000').
        :return: JSON com análise e links para reviews, problemas e comparações.
        """
        import asyncio

        searches = {
            "reviews": f"{product_name} review test análise",
            "problems": f"{product_name} problemas defeitos reclamações",
            "durability": f"{product_name} durabilidade qualidade",
            "comparison": f"{product_name} vs alternativa comparação",
        }

        all_results = {}
        tasks = {k: self._search(v) for k, v in searches.items()}
        for k, task in tasks.items():
            all_results[k] = await task

        # Build structured response with real URLs
        analysis = {
            "product": product_name,
            "price_context": price_range or "Não especificado",
            "reviews": [
                {"title": r.get("title", ""), "url": r.get("url", ""), "snippet": r.get("content", r.get("snippet", ""))[:200]}
                for r in (all_results.get("reviews") or [])[:5]
            ],
            "known_issues": [
                {"title": r.get("title", ""), "url": r.get("url", ""), "snippet": r.get("content", "")[:200]}
                for r in (all_results.get("problems") or [])[:5]
            ],
            "durability_info": [
                {"title": r.get("title", ""), "url": r.get("url", ""), "snippet": r.get("content", "")[:200]}
                for r in (all_results.get("durability") or [])[:5]
            ],
            "alternatives": [
                {"title": r.get("title", ""), "url": r.get("url", ""), "snippet": r.get("content", "")[:200]}
                for r in (all_results.get("comparison") or [])[:5]
            ],
        }

        return json.dumps(analysis, ensure_ascii=False)

    async def compare_products(
        self,
        products: str,
        __request__: Request = None,
        __user__: dict = {},
    ) -> str:
        """
        Compara múltiplos produtos lado a lado com links.

        :param products: JSON array, ex: '["Samsung QN90C", "LG C4"]'.
        :return: JSON com análise comparativa.
        """
        try:
            product_list = json.loads(products)
        except (json.JSONDecodeError, TypeError):
            return json.dumps({"error": 'Formato inválido. Use: ["Produto A", "Produto B"]'})

        if not isinstance(product_list, list) or len(product_list) < 2 or len(product_list) > 5:
            return json.dumps({"error": "Compare de 2 a 5 produtos."})

        import asyncio

        async def get_info(name: str) -> dict:
            result = await self.analyze_product(name)
            try:
                return json.loads(result)
            except json.JSONDecodeError:
                return {"product": name, "error": "analysis failed"}

        analyses = await asyncio.gather(*[get_info(p) for p in product_list], return_exceptions=True)

        return json.dumps({
            "comparison": [a if isinstance(a, dict) else {"product": p, "error": str(a)} for a, p in zip(analyses, product_list)],
            "total_compared": len(product_list),
        }, ensure_ascii=False)
