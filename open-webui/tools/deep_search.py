"""
title: Deep Search
author: OpenWebUI Powerhouse
version: 0.3.0
description: Multi-step deep web research — searches, reads pages, and synthesizes findings. Supports SearXNG and optional Google CSE.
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
        GOOGLE_CSE_API_KEY: str = Field(
            default="",
            description="Google Programmable Search API key (free, 100 queries/day). Get one at https://developers.google.com/custom-search/v1/overview",
        )
        GOOGLE_CSE_CX: str = Field(
            default="",
            description="Google Programmable Search Engine ID. Create at https://programmablesearchengine.google.com/",
        )

    def __init__(self):
        self.valves = self.Valves()

    async def _search_searxng(self, query: str, language: str = "pt-BR") -> list[dict]:
        """Internal: search SearXNG and return results."""
        import aiohttp

        params = {
            "q": query,
            "format": "json",
            "language": language,
            "pageno": 1,
        }

        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=25)) as session:
                async with session.get(
                    f"{SEARXNG_BASE}/search",
                    params=params,
                    headers={"User-Agent": "OpenWebUI/1.0 DeepResearch/1.0"},
                ) as resp:
                    if resp.status != 200:
                        return []
                    data = await resp.json()
                    return data.get("results", [])
        except Exception as e:
            log.exception(f"SearXNG error: {e}")
            return []

    async def _search_google_cse(self, query: str) -> list[dict]:
        """Internal: search using Google Programmable Search (if configured)."""
        import aiohttp

        if not self.valves.GOOGLE_CSE_API_KEY or not self.valves.GOOGLE_CSE_CX:
            return []

        url = "https://www.googleapis.com/customsearch/v1"
        params = {
            "key": self.valves.GOOGLE_CSE_API_KEY,
            "cx": self.valves.GOOGLE_CSE_CX,
            "q": query,
            "lr": "lang_pt",
            "num": 10,
        }

        try:
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as session:
                async with session.get(url, params=params) as resp:
                    if resp.status != 200:
                        log.error(f"Google CSE error: {resp.status}")
                        return []
                    data = await resp.json()
                    results = []
                    for item in data.get("items", []):
                        results.append(
                            {
                                "title": item.get("title", ""),
                                "url": item.get("link", ""),
                                "snippet": item.get("snippet", ""),
                                "engine": "google_cse",
                            }
                        )
                    return results
        except Exception as e:
            log.exception(f"Google CSE error: {e}")
            return []

    async def _search_all(self, query: str) -> list[dict]:
        """Search using all available engines, return deduplicated results."""
        # Try Google CSE first (if configured), then SearXNG
        results = await self._search_google_cse(query)
        if not results:
            results = await self._search_searxng(query)

        # If empty, try once more with slightly different query
        if not results:
            results = await self._search_searxng(query, "en")

        # Deduplicate by URL
        seen = set()
        unique = []
        for r in results:
            url = r.get("url", "")
            if url and url not in seen:
                seen.add(url)
                unique.append(r)

        return unique

    async def deep_search(
        self,
        query: str,
        context: str = "",
        max_results: int = 8,
        read_pages: bool = True,
        __request__: Request = None,
        __user__: dict = {},
    ) -> str:
        """
        Perform deep multi-step web research on any topic.
        Generates multiple search queries, executes them in parallel,
        reads full pages, and returns structured findings with URLs.

        :param query: The research question or topic to investigate deeply.
        :param context: Optional context about what you already know or what angle to focus on.
        :param max_results: Maximum results to return (default 8, max 15).
        :param read_pages: Whether to fetch full page content (true) or just snippets (false).
        :return: JSON with sources (title, url, snippet) for each finding.
        """
        import asyncio
        from urllib.parse import quote

        max_results = min(max_results, 15)

        # Generate multiple search queries
        queries = [query]
        if context:
            queries.append(f"{query} {context}")
        queries.append(f"{query} review")
        queries.append(f"{query} comprar")

        # Execute all searches
        all_results = []
        tasks = [self._search_all(q) for q in queries[:4]]
        search_results = await asyncio.gather(*tasks, return_exceptions=True)

        for q, results in zip(queries[:4], search_results):
            if isinstance(results, list):
                for r in results:
                    all_results.append(
                        {
                            "query": q,
                            "title": r.get("title", ""),
                            "url": r.get("url", ""),
                            "snippet": r.get("snippet", r.get("content", "")),
                            "engine": r.get("engine", ""),
                        }
                    )

        # Deduplicate
        seen_urls = set()
        unique_results = []
        for r in all_results:
            url = r.get("url", "")
            if url and url not in seen_urls:
                seen_urls.add(url)
                unique_results.append(r)

        # Fetch full pages if requested
        sources = []
        if read_pages and unique_results:
            top = unique_results[:max_results]
            fetch_tasks = []
            for r in top:
                fetch_tasks.append(self._fetch_page_text(r["url"], 3000))
            fetched = await asyncio.gather(*fetch_tasks, return_exceptions=True)
            for r, text in zip(top, fetched):
                sources.append(
                    {
                        "title": r["title"],
                        "url": r["url"],
                        "snippet": r["snippet"],
                        "full_text": text if isinstance(text, str) and len(text) > 100 else "",
                    }
                )
        elif unique_results:
            sources = [
                {"title": r["title"], "url": r["url"], "snippet": r["snippet"]}
                for r in unique_results[:max_results]
            ]
        else:
            sources = []

        return json.dumps(
            {
                "query": query,
                "total_sources_found": len(unique_results),
                "sources": sources,
                "note": "Use os links reais acima como fonte. Se houver poucos resultados, tente pesquisar com termos diferentes.",
            },
            ensure_ascii=False,
        )

    async def _fetch_page_text(self, url: str, max_chars: int = 3000) -> str:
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
