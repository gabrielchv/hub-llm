"""
title: Brazilian Price Search
author: OpenWebUI Powerhouse
version: 1.0.0
description: Busca produtos reais no mercado brasileiro (Mercado Livre, Amazon, AliExpress, Magalu, Netshoes, Centauro, Enjoei, OLX) via o serviço scraper com navegador logado. Retorna preços em BRL, vendedor, avaliação e links reais, ordenados do menor preço.
requirements: aiohttp
"""

import json
import os
import asyncio
import aiohttp
from typing import Optional
from pydantic import BaseModel, Field
from fastapi import Request

# All stores handled by the scraper service.
_ALL_STORES = [
    "mercadolivre",
    "amazon",
    "aliexpress",
    "magalu",
    "netshoes",
    "centauro",
    "enjoei",
    "olx",
]


class Tools:
    class Valves(BaseModel):
        SCRAPER_BASE_URL: str = Field(
            default=os.getenv("SCRAPER_BASE_URL", "http://scraper:8090"),
            description="Base URL of the internal scraper service.",
        )
        TOTAL_TIMEOUT_S: int = Field(
            default=240,
            description="Hard cap for one search (scraping is slow by design — precision over speed).",
        )

    def __init__(self):
        self.valves = self.Valves()
        self.citation = False  # we emit our own product citations

    async def _emit_status(self, emitter, desc: str, done: bool = False):
        if emitter:
            await emitter({"type": "status", "data": {"description": desc, "done": done}})

    async def _emit_citation(self, emitter, product: dict):
        if not emitter:
            return
        title = product.get("title") or product.get("url") or "produto"
        url = product.get("url") or ""
        price = product.get("price_brl")
        snippet = f"{title} — R$ {price}" if price is not None else title
        await emitter(
            {
                "type": "citation",
                "data": {
                    "document": [snippet],
                    "metadata": [{"source": title, "url": url}],
                    "source": {"name": title, "url": url},
                },
            }
        )

    async def search_brazilian_market(
        self,
        product: str,
        stores: Optional[str] = None,
        max_pages: int = 2,
        min_price_brl: float = 0,
        max_price_brl: float = 0,
        verify: bool = True,
        __request__: Request = None,
        __user__: dict = {},
        __event_emitter__=None,
    ) -> str:
        """
        Busca um produto nas maiores lojas brasileiras e retorna listagens reais ordenadas por preço.
        O navegador logado renderiza cada loja, extrai dados estruturados (título, preço em BRL,
        vendedor, avaliação, estoque, frete) e links diretos de compra. Leva alguns segundos —
        prioriza precisão, não velocidade.

        :param product: Nome do produto (ex: 'Vans Half Cab Pro tamanho 40', 'TV 65 OLED').
        :param stores: Lista separada por vírgula (ex: 'mercadolivre,amazon'). Vazio = todas.
        :param max_pages: Páginas por loja para cobrir a categoria (default 2).
        :param min_price_brl: Preço mínimo em R$ (0 = sem limite).
        :param max_price_brl: Preço máximo em R$ (0 = sem limite).
        :param verify: Reabre as melhores ofertas para confirmar preço/estoque ao vivo (default true).
        :return: JSON com produtos (store, title, price_brl, url, seller, rating, in_stock).
        """
        store_list = (
            [s.strip() for s in stores.split(",") if s.strip()] if stores else _ALL_STORES
        )
        payload = {
            "stores": store_list,
            "query": product,
            "max_pages": max_pages,
            "min_price_brl": min_price_brl,
            "max_price_brl": max_price_brl,
            "verify": verify,
        }

        await self._emit_status(
            __event_emitter__, f"Buscando '{product}' em {len(store_list)} lojas…"
        )

        timeout = aiohttp.ClientTimeout(total=self.valves.TOTAL_TIMEOUT_S, connect=5, sock_connect=5)
        try:
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(
                    f"{self.valves.SCRAPER_BASE_URL}/search", json=payload
                ) as resp:
                    if resp.status != 200:
                        body = await resp.text()
                        await self._emit_status(__event_emitter__, f"Falha na busca (HTTP {resp.status})", True)
                        return json.dumps(
                            {
                                "error": f"scraper HTTP {resp.status}",
                                "detail": body[:300],
                                "hint": "Verifique se o serviço scraper está no ar e se as lojas têm login válido.",
                            },
                            ensure_ascii=False,
                        )
                    data = await resp.json()
        except asyncio.TimeoutError:
            await self._emit_status(__event_emitter__, "Tempo esgotado", True)
            return json.dumps(
                {"error": f"timeout após {self.valves.TOTAL_TIMEOUT_S}s", "hint": "Tente menos lojas ou max_pages menor."},
                ensure_ascii=False,
            )
        except aiohttp.ClientError as e:
            await self._emit_status(__event_emitter__, "Erro de conexão", True)
            return json.dumps({"error": f"connection error: {e}"}, ensure_ascii=False)

        results = data.get("results", [])
        for p in results[:10]:
            await self._emit_citation(__event_emitter__, p)
        await self._emit_status(__event_emitter__, f"{len(results)} produtos encontrados", True)

        return json.dumps(
            {
                "product": product,
                "stores": data.get("stores", store_list),
                "total_found": len(results),
                "results": results,
                "note": data.get("note", ""),
            },
            ensure_ascii=False,
        )
