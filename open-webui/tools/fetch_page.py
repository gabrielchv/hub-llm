"""
title: Fetch Page
author: OpenWebUI Powerhouse
version: 1.0.0
description: Fetches the readable content of a web page. JS-heavy pages are rendered by the logged-in scraper browser; static pages use a fast HTTP fetch.
requirements: aiohttp, beautifulsoup4
"""

import json
import os
import logging
import aiohttp
from typing import Optional
from pydantic import BaseModel, Field
from fastapi import Request

log = logging.getLogger(__name__)

# Hosts that need JS rendering / anti-bot bypass -> route through the scraper browser.
_JS_HOSTS = (
    "mercadolivre",
    "mercadolibre",
    "amazon.",
    "aliexpress",
    "magazineluiza",
    "netshoes",
    "centauro",
    "enjoei",
    "olx.com",
)


class Tools:
    class Valves(BaseModel):
        SCRAPER_BASE_URL: str = Field(
            default=os.getenv("SCRAPER_BASE_URL", "http://scraper:8090"),
            description="Base URL of the internal scraper service (for JS-heavy pages).",
        )

    def __init__(self):
        self.valves = self.Valves()

    def _needs_browser(self, url: str) -> bool:
        u = url.lower()
        return any(h in u for h in _JS_HOSTS)

    async def _via_scraper(self, url: str) -> dict:
        timeout = aiohttp.ClientTimeout(total=120, connect=5)
        async with aiohttp.ClientSession(timeout=timeout) as s:
            async with s.post(f"{self.valves.SCRAPER_BASE_URL}/product", json={"url": url}) as r:
                if r.status != 200:
                    return {"error": f"scraper HTTP {r.status}", "url": url}
                data = await r.json()
                return {"title": url, "url": data.get("url", url), "content": data.get("text", ""), "content_length": len(data.get("text", ""))}

    async def _via_http(self, url: str, max_chars: int) -> dict:
        import re
        from bs4 import BeautifulSoup

        headers = {
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
        }
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=15), headers=headers) as s:
            async with s.get(url, ssl=True, allow_redirects=True) as resp:
                if resp.status != 200:
                    return {"error": f"HTTP {resp.status}", "url": url}
                html = await resp.text()
        soup = BeautifulSoup(html, "html.parser")
        for tag in soup(["script", "style", "nav", "footer", "header", "aside", "iframe", "noscript"]):
            tag.decompose()
        title = soup.title.string.strip() if soup.title and soup.title.string else url
        main = soup.find("main") or soup.find("article") or soup.find("body") or soup
        text = re.sub(r"\n{3,}", "\n\n", main.get_text(separator="\n", strip=True))[:max_chars]
        return {"title": title, "url": url, "content": text, "content_length": len(text)}

    async def fetch_page(
        self,
        url: str,
        max_chars: int = 8000,
        __request__: Request = None,
        __user__: dict = {},
    ) -> str:
        """
        Fetch the readable text of a web page. Brazilian store pages and other JS-heavy sites
        are rendered by the logged-in scraper browser; simple static pages use a fast HTTP fetch.

        :param url: Full URL (including https://).
        :param max_chars: Max characters for the static path (default 8000, max 20000).
        :return: JSON with title, url, content, content_length.
        """
        max_chars = min(max_chars, 20000)
        try:
            if self._needs_browser(url):
                return json.dumps(await self._via_scraper(url), ensure_ascii=False)
            return json.dumps(await self._via_http(url, max_chars), ensure_ascii=False)
        except Exception as e:
            log.exception("fetch_page error")
            return json.dumps({"error": str(e), "url": url}, ensure_ascii=False)
