"""Patchright + real-Chrome persistent-context manager.

One browser context at a time (2-core / 8 GB box). Persistent profile per store keeps the
logged-in session. Headful under Xvfb (set by the container entrypoint). All browser access is
serialized behind a single lock; heavy extraction happens outside the lock on captured HTML.
"""
from __future__ import annotations

import asyncio
import logging
import os
import random
from pathlib import Path
from typing import Any, Optional

from . import config
from .stores import PageCtx, StoreAdapter
from .util import human_pause

log = logging.getLogger("scraper.browser")

_CHROME_ARGS = [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-features=site-per-process,IsolateOrigins",
    "--js-flags=--max-old-space-size=256",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1366,900",
    "--mute-audio",
]

_BLOCK_TYPES = {"image", "media", "font"}


class BrowserManager:
    def __init__(self) -> None:
        self._pw = None
        self._context = None
        self._current_store: Optional[str] = None
        self._lock = asyncio.Lock()

    async def start(self) -> None:
        if self._pw is None:
            from patchright.async_api import async_playwright

            self._pw = await async_playwright().start()

    async def close(self) -> None:
        if self._context is not None:
            try:
                await self._context.close()
            except Exception:
                pass
            self._context = None
            self._current_store = None
        if self._pw is not None:
            await self._pw.stop()
            self._pw = None

    async def _open(self, store: str) -> None:
        """Ensure the persistent context for `store` is the live one (close any other)."""
        if self._current_store == store and self._context is not None:
            return
        if self._context is not None:
            try:
                await self._context.close()
            except Exception:
                pass
            self._context = None
        user_dir = Path(config.PROFILE_DIR) / store
        user_dir.mkdir(parents=True, exist_ok=True)
        self._context = await self._pw.chromium.launch_persistent_context(
            user_data_dir=str(user_dir),
            channel=config.CHROME_CHANNEL,
            headless=False,
            no_viewport=True,
            args=_CHROME_ARGS,
        )
        self._context.set_default_navigation_timeout(config.NAV_TIMEOUT_MS)
        await self._context.route("**/*", self._maybe_block)
        self._current_store = store

    async def _maybe_block(self, route) -> None:
        try:
            if route.request.resource_type in _BLOCK_TYPES:
                await route.abort()
            else:
                await route.continue_()
        except Exception:
            try:
                await route.continue_()
            except Exception:
                pass

    async def _humanize(self, page) -> None:
        """A little mouse jitter + variable scroll so behavior isn't robotic."""
        try:
            await page.mouse.move(random.randint(60, 900), random.randint(60, 500), steps=8)
            await page.mouse.wheel(0, random.randint(400, 1600))
        except Exception:
            pass
        await human_pause(0.6, 1.8)

    async def _scroll(self, page, rounds: int = 6) -> None:
        for _ in range(rounds):
            try:
                await page.mouse.wheel(0, random.randint(1200, 2400))
            except Exception:
                break
            await human_pause(0.8, 2.0)

    async def fetch(
        self, adapter: StoreAdapter, query: str, sort: str, page_no: int
    ) -> dict[str, Any]:
        """Navigate to one search page. Returns html, url, and any tier-0 JSON records.

        Holds the browser lock only for the live-browser work; extraction is done by the
        caller afterwards on the returned HTML.
        """
        url = adapter.search_url(query, sort, page_no)
        async with self._lock:
            await self._open(adapter.name)
            page = self._context.pages[0] if self._context.pages else await self._context.new_page()
            log.info("fetch %s p%d: %s", adapter.name, page_no, url)
            try:
                await page.goto(url, wait_until="domcontentloaded")
            except Exception as e:
                log.warning("goto failed %s: %s", url, e)
                return {"html": "", "url": url, "tier0": [], "error": str(e)}
            try:
                await page.wait_for_selector(adapter.wait_selector, timeout=config.NAV_TIMEOUT_MS)
            except Exception:
                pass  # some stores never match the guessed selector; keep going with what rendered
            await self._humanize(page)
            if adapter.scroll:
                await self._scroll(page)
            html = await page.content()
            base_url = page.url
            tier0: list[dict[str, Any]] = []
            if adapter.tier0 is not None:
                try:
                    tier0 = await adapter.tier0(PageCtx(query, base_url, html, page))
                except Exception as e:
                    log.warning("tier0 %s failed: %s", adapter.name, e)
            await human_pause()  # inter-page pacing
            return {"html": html, "url": base_url, "tier0": tier0}

    async def fetch_product(self, url: str, store: Optional[str]) -> dict[str, Any]:
        async with self._lock:
            await self._open(store or self._current_store or "generic")
            page = self._context.pages[0] if self._context.pages else await self._context.new_page()
            try:
                await page.goto(url, wait_until="domcontentloaded")
            except Exception as e:
                return {"html": "", "url": url, "error": str(e)}
            await self._humanize(page)
            html = await page.content()
            await human_pause()
            return {"html": html, "url": page.url}


manager = BrowserManager()
