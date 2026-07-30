# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A self-hosted Open WebUI stack whose purpose is precise Brazilian e-commerce product search. Three
containers: **Open WebUI** (chat UI, the only user-facing port), **SearXNG** (general web search),
and **scraper** (FastAPI + a logged-in stealth Chrome that renders store pages and extracts
products).

Design constraints that explain nearly every decision in the codebase (from
`docs/research/product-search-powerhouse.md`, the design source of truth):

- **Target host is a 2-core / 8 GB Linux Mint notebook on a residential Brazilian IP.** The
  residential IP is the whole reason scraping works — datacenter IPs get 403/CAPTCHA from every
  target store. Do not move the scraper to cloud.
- **No local LLM.** DeepSeek V4-flash (OpenAI-compatible API) does all generation *and* extraction.
- **Browser concurrency is exactly 1** — one persistent context at a time, serialized behind a lock.
- **Precision over speed.** Slow, human-paced, serial scraping is intentional; it is also the
  anti-ban posture.

## Commands

```bash
# Bring up the stack (Mint prod box; no GPU)
docker compose up -d

# Dev box with an NVIDIA GPU — re-adds Ollama for local-model experiments
docker compose -f docker-compose.yml -f docker-compose.gpu.yml up -d

# Rebuild only the scraper after editing scraper/*.py
docker compose up -d --build scraper

docker compose logs -f scraper
docker compose logs -f open-webui

# Health / smoke tests
curl http://localhost:8090/health
curl -X POST http://localhost:8090/search \
  -H 'Content-Type: application/json' \
  -d '{"store":"magalu","query":"vans half cab 40","max_pages":1,"verify":false}'
curl -X POST http://localhost:8090/product \
  -H 'Content-Type: application/json' -d '{"url":"https://..."}'
```

### Seeding a store login (required before a `needs_login` store returns anything)

One-time, headful, on a machine with a screen:

```bash
xhost +local:docker          # once, on the host
docker compose run --rm \
  -e DISPLAY=$DISPLAY -v /tmp/.X11-unix:/tmp/.X11-unix \
  scraper python -m scraper.login_store mercadolivre
```

Log in by hand (2FA/CAPTCHA included), press Enter. Session lands in
`scraper/profiles/<store>/`. **Never log in to Amazon** — it is scraped logged-out on purpose
(highest account-ban risk).

### Open WebUI wiring (manual, in the UI)

- Register the scraper as a **Global** OpenAPI tool server at `http://scraper:8090` — global, not
  user, because it must be backend-reachable.
- `open-webui/tools/*.py` are Open WebUI Tools, pasted into the UI (Workspace → Tools), not
  auto-loaded from disk. Their `title:`/`version:` docstring header is Open WebUI metadata.

No test suite, linter, or formatter is configured in this repo.

## Scraper architecture

Request path: `app.py` (FastAPI) → `search.py` (orchestration) → `browser.py` (render) →
`extract.py` / `rules.py` (tiered extraction) → `schema.py` (normalize) → optional `verify.py`.

### The tier ladder (the core idea — LLM is the exception path)

`search._extract_page` tries cheapest-first and only escalates when the cheap tiers come back
thin (`< 3` records):

| Tier | Where | LLM tokens |
|---|---|---|
| 0 — embedded JSON (`__NEXT_DATA__`, `window.runParams`, internal XHR) | `stores.py` (`_tier0_embedded`, `_centauro_tier0`) | none |
| 1 — JSON-LD / microdata | `extract.extruct_products` | none |
| 2a — cached selector rule replay | `rules.apply_rule` | none |
| 2b — LLM synthesizes a rule, or extracts cards directly | `extract.synthesize_rule` / `extract.llm_extract_cards` | yes, only here |

All surviving candidate sets are merged: the largest set becomes `primary`, and
`search._backfill` fills its empty fields from the others matched by canonical URL (field-delta).
Every record carries a `tier` provenance string (`json`/`jsonld`/`rule`/`llm`).

### Self-healing selectors

`util.layout_fingerprint` hashes the sorted class / `data-testid` set inside the results
container. Rules are cached on disk as `<store>__<fingerprint>.json`. A rule is discarded and
re-synthesized when the fingerprint changes **or** `rules.null_rate` (fraction of empty
title/price/url) exceeds `0.5`. This is deliberate: no store selector in `stores.py` was ever
verified against a live DOM (see the module header and research §7), so selector rot is the
expected steady state, not an exception.

### Non-obvious invariants

- **`util.parse_brl` is the only authority on price.** pt-BR convention (dot = thousands, comma =
  decimal). It re-parses anything the LLM returns — never trust LLM arithmetic. `normalize()`
  re-runs it over string prices even when an earlier tier already set a value.
- **Browser lock scope**: `browser.py` holds `self._lock` only for live-browser work and returns
  raw HTML; all parsing/LLM work happens outside the lock in `search.py`. Keep it that way — the
  lock is what enforces concurrency 1.
- **Images/media/fonts are route-aborted** (`_BLOCK_TYPES`) — the single biggest CPU/RAM lever on
  a 2-core box.
- **Open WebUI tools must return errors as JSON `{"error", "hint"}`, never raise.** DeepSeek's
  native tool-calling is the known reliability risk in this design; sharp docstrings, `:param:`
  lines, and type hints on every argument are what make the model pick the right tool.
- Two caches, different keys: results by `store|query|sort|max_pages` with a TTL
  (`RESULT_TTL_S`, 40 min default), extractions by cleaned-HTML hash with no TTL.
  The verify pass always runs live and overrides cached prices for the shortlist —
  *cache the long tail, verify the head*.

## Adding a store

Add a `StoreAdapter` to `stores.REGISTRY` plus a URL builder. Minimum: `name`, `search_url(q,
sort, page)`, `results_container_css`, `card_css_hints` (the first hint is also the LLM's sample
card), `wait_selector`. Add a `tier0` callable if the store ships product JSON in the page. Set
`scroll=True` for infinite-scroll CSR stores (Enjoei). Then add the store's home URL to
`login_store.HOME_URLS` if it needs a session, and to `_ALL_STORES` in
`open-webui/tools/brazilian_price_search.py` and `_JS_HOSTS` in `fetch_page.py`.

## Networking quirks

- SearXNG runs `network_mode: "host"`, so the other containers cannot reach it as `searxng:8080`.
  The Open WebUI tools hit `http://host.docker.internal:8080` instead (`extra_hosts` supplies the
  gateway). Anything new that talks to SearXNG must use the same address.
- The scraper is published on `127.0.0.1:8090` only — host-local for curl, `scraper:8090` over the
  compose network for Open WebUI. Do not bind it to `0.0.0.0`.
- `RAG_EMBEDDING_ENGINE` must be **empty** to select Open WebUI's built-in SentenceTransformers.
  The value `sentence_transformers` that the research doc suggests crashes startup — compose has
  the corrected value.

## Repo state

Only `docker-compose.yml` is tracked by git; everything else is currently untracked. `.env` holds
live secrets (DeepSeek key, `WEBUI_SECRET_KEY`, SearXNG secret) and is not committed — keep it
that way. `searxng-settings.yml` has a `secret_key` inline; treat it as a secret too.

`terraform/`, `nginx/openwebui.conf`, and `scripts/migrate-to-gcloud.sh` target a GCP + public-domain
deploy and are **not used** by the LAN deployment described above (research §10). They still carry
placeholder values (`your-project-id`, `your-domain.com`).

`graphify-out/` and `docs/research/graphify-out/` are generated knowledge-graph artifacts, not
source.
