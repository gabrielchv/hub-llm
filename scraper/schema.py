"""Normalized data models shared across the scraper service."""
from __future__ import annotations

from typing import Optional
from pydantic import BaseModel, Field


class Product(BaseModel):
    """One product as returned to callers. Every field nullable except title/store."""

    store: str
    title: str
    price_brl: Optional[float] = Field(None, description="numeric BRL, no symbol e.g. 1299.90")
    original_price_brl: Optional[float] = None
    url: Optional[str] = None
    seller: Optional[str] = None
    rating: Optional[float] = None
    reviews_count: Optional[int] = None
    in_stock: Optional[bool] = None
    shipping_sp: Optional[str] = None
    image: Optional[str] = None
    # Provenance: which extraction tier produced this record (json/jsonld/rule/llm).
    tier: Optional[str] = None
    verified: bool = False


class SearchRequest(BaseModel):
    store: Optional[str] = None
    stores: Optional[list[str]] = None
    query: str
    category: Optional[str] = None
    max_pages: int = Field(2, ge=1, le=10)
    min_price_brl: float = 0.0
    max_price_brl: float = 0.0
    verify: bool = False
    verify_top_n: int = Field(5, ge=0, le=20)


class SearchResponse(BaseModel):
    query: str
    stores: list[str]
    total: int
    results: list[Product]
    note: str = ""


class ProductRequest(BaseModel):
    url: str
    store: Optional[str] = None


class RawExtraction(BaseModel):
    """Internal: an LLM/rule extraction result before normalization."""

    products: list[Product]
