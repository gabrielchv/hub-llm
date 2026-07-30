"""One-time headful login to seed a store's persistent profile.

Run on a machine WITH a screen (the notebook), showing the window via the host X server:

    xhost +local:docker    # once, on the host
    docker compose run --rm \
        -e DISPLAY=$DISPLAY -v /tmp/.X11-unix:/tmp/.X11-unix \
        scraper python -m scraper.login_store mercadolivre

Log in by hand (solve any 2FA/CAPTCHA), then press Enter in the terminal. The profile under
/data/profiles/<store> now holds the authenticated session; re-run if it expires.
Amazon is scraped logged-OUT — do not log in there.
"""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

from . import config

HOME_URLS = {
    "mercadolivre": "https://www.mercadolivre.com.br/",
    "aliexpress": "https://pt.aliexpress.com/",
    "magalu": "https://www.magazineluiza.com.br/",
    "netshoes": "https://www.netshoes.com.br/",
    "centauro": "https://www.centauro.com.br/",
    "enjoei": "https://www.enjoei.com.br/",
    "olx": "https://www.olx.com.br/",
}


async def main(store: str) -> None:
    if store not in HOME_URLS:
        print(f"Unknown store '{store}'. Options: {', '.join(HOME_URLS)}")
        sys.exit(1)
    from patchright.async_api import async_playwright

    user_dir = Path(config.PROFILE_DIR) / store
    user_dir.mkdir(parents=True, exist_ok=True)
    async with async_playwright() as p:
        ctx = await p.chromium.launch_persistent_context(
            user_data_dir=str(user_dir),
            channel=config.CHROME_CHANNEL,
            headless=False,
            no_viewport=True,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--start-maximized"],
        )
        page = ctx.pages[0] if ctx.pages else await ctx.new_page()
        await page.goto(HOME_URLS[store])
        print(f"\n>>> Log in to {store} in the browser window, then press Enter here to save.\n")
        await asyncio.get_event_loop().run_in_executor(None, input)
        await ctx.close()
        print(f"Saved profile at {user_dir}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: python -m scraper.login_store <store>")
        sys.exit(1)
    asyncio.run(main(sys.argv[1]))
