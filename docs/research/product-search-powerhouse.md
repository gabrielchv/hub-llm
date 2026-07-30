# Brazilian Product Search Powerhouse — Research & Build Knowledge (2026)

> Consolidated from four parallel research tracks (browser stealth, per-store scraping,
> LLM extraction, Open WebUI + low-RAM ops). This document is the single source of truth
> for building the new product-search subsystem. All facts are dated 2026; every store
> selector below is UNVERIFIED (see caveat §7) and must be confirmed live inside the real
> logged-in Chromium session.

## 0. Problem & environment (fixed constraints)

- **Notebook: Linux Mint, Intel i3-1005G1 (2 cores / 4 threads, ~1.2 GHz, Ice Lake),
  no discrete GPU, ~8 GB RAM.** Home LAN → RESIDENTIAL Brazilian IP — the single most
  valuable asset: it removes the datacenter-ASN signal that triggers instant hard blocks.
- **Weak CPU + 8 GB RAM are the twin ceilings.** No local LLM (DeepSeek cloud does all
  generation+extraction). No GPU → remove all CUDA/nvidia config. Chromium concurrency
  = **1 context at a time** (2 cores). Precision > speed (user directive) makes serial,
  slow processing acceptable — which also happens to be the anti-ban posture.
- **Everything runs ON the Mint notebook; accessed from other LAN devices** (mainly the
  user's main work laptop). No public exposure, no cloud. The GCP/Terraform + public-domain
  nginx artifacts in the repo are NOT used for this deployment (§10).
- **Screen present** on the notebook → headful one-time login is possible directly.
- **User logs into store accounts** (ML, AliExpress, Magalu, Netshoes, Enjoei, OLX;
  Amazon scraped logged-OUT — §2).
- **DeepSeek V4-flash for ALL LLM work** (extraction + chat). No costlier models
  (`deepseek-v4-pro`, frontier tool-callers) — user directive.
- Existing stack: Open WebUI + Ollama (embeddings) + SearXNG, `docker-compose.yml`.

## 1. Root cause of the current failure

Two broken layers, both confirmed by research (every datacenter fetch to ML/Amazon/Magalu/
Netshoes/Centauro/OLX returned 403/503 during research):

1. **Discovery** — SearXNG scrapes Google/Bing from a datacenter IP → throttled/blocked →
   only Startpage/Wikipedia survive → garbage product results.
2. **Extraction** — tools use static `aiohttp` + `BeautifulSoup`. Target stores are JS SPAs
   behind Cloudflare / DataDome / Radware / AWS WAF / Alibaba baxia → 403 / CAPTCHA / empty
   shell → zero prices.

A browser alone does NOT fix this on a datacenter IP — the residential home IP does. The
notebook move is what makes the whole design viable.

## 2. Browser layer — stealth & sessions

**Tooling (2026):**
- **Use Patchright** (Python) as a drop-in Playwright replacement, with `channel="chrome"`
  (real system Chrome → authentic TLS/JA4/UA). It patches the decisive leak: Playwright's
  `Runtime.enable` CDP handshake. Login/persistent-context code stays vanilla-Playwright.
- **Headful under Xvfb** inside Docker (materially less detectable than `--headless=new`).
- **Do NOT use** `playwright-extra` / `playwright-stealth` (unmaintained since 2023, broken vs
  modern anti-bot), `rebrowser-playwright`, or `undetected-chromedriver`.
- **Fallbacks:** `nodriver` for a store that hard-blocks Patchright (AGPL — fine self-hosted);
  `Camoufox(humanize=True)` only for one stubborn store (200 MB+/instance — too heavy as default).
- **`curl_cffi` as tier-0** for any endpoint that returns data without JS (impersonates a real
  browser TLS, uses the profile's cookies, near-zero RAM).

**Sessions:**
- **`launch_persistent_context(user_data_dir=/data/profiles/<store>)` — one dir per store.**
  Persists cookies + localStorage + IndexedDB + device-trust cookies (better than
  `storage_state` JSON for a stay-logged-in bot). A profile dir locks to one process → aligns
  with the 1–2 concurrency budget.
- **Seed by one-time headful manual login** on the notebook screen (solve 2FA/CAPTCHA once).
- **Detect expiry behaviorally each run**: navigate to an account-only page, assert a
  logged-in-only selector (e.g. "Minha conta"); if missing/redirected to `/login` → alert +
  queue headful re-login. Never trust cookie presence alone.
- **Do NOT override** UA/timezone/locale/viewport/WebGL — on a real notebook + real Chrome the
  genuine fingerprint IS the advantage; spoof-vs-real mismatch is a detection vector.

**Ban avoidance (the dominant remaining risk = behavioral velocity, not fingerprint):**
- Randomized **2–8 s** delays between pages (never fixed 1 s), real mouse movement + variable
  scroll depth, idle gaps, **no 24/7 periodicity**.
- **Concurrency = 1 per store account**, 1–2 overall.
- Human-scale volume: hundreds of page views/day spread out, not thousands/hour.
- Cache aggressively; never re-fetch. Vary entry points / navigation order (DataDome 2025 does
  intent-based detection).
- **Amazon BR is the most fragile target** (3-tier defense + session scoring; tightened its
  policy vs automated collection in 2026). ⚠️ Logged-in scraping ties activity to a real
  account → **prefer logged-OUT scraping for Amazon** (listings/prices are visible logged-out).

## 3. Per-store adapters

Extraction priority per store: **Tier-0 embedded JSON / internal XHR** (cheapest, exact, no
LLM) → **Tier-1 `extruct` JSON-LD/microdata** → **Tier-2 `selectolax` card-scope + DeepSeek
V4-flash** (resilient fallback).

| Store | Anti-bot (severity) | Best data source | Render |
|---|---|---|---|
| Mercado Livre | ML edge fingerprint/rate-limit (moderate) | DOM cards (API dead for search) | Client JS |
| Amazon BR | AWS WAF + CAPTCHA/503 (**high**) | SSR HTML cards (scrape logged-OUT) | Mostly SSR |
| AliExpress BR | Alibaba baxia/slider `x5sec` (**high**) | `window.runParams` JSON + DOM | SSR cards + AJAX detail |
| Magazine Luiza | Radware Bot Manager (mod-high) | **`__NEXT_DATA__` JSON** | Next.js SSR |
| Netshoes | WAF 403 (med-high) | intercept internal `/api/` XHR (Elastic) | Custom React |
| Centauro | WAF 403 (med-high) | **VTEX Intelligent Search XHR** | VTEX IO SPA |
| Enjoei | lighter block (moderate) | intercept internal `/api/` XHR | Vue CSR (empty shell) |
| OLX | **DataDome (high)** | **`__NEXT_DATA__` / Apollo JSON** | Next.js SSR |

Per-store URL / sort / selector detail (all sort params + selectors marked ❓ must be
confirmed live by clicking the store's sort control in DevTools):

- **Mercado Livre** — search `https://lista.mercadolivre.com.br/<kw>` (spaces→`-`); price sort
  is a **path segment** `_OrderId_PRICE` (asc) / `_OrderId_PRICE*DESC`; pagination `_Desde_49`.
  Selectors (two layouts coexist — feed both to LLM): legacy `ol.ui-search-layout` >
  `li.ui-search-layout__item`, title `h2.ui-search-item__title`, price
  `span.andes-money-amount__fraction`; new "poly" `poly-card`, `poly-component__title`,
  `poly-component__price`, `poly-component__seller`.
- **Amazon BR** — `https://www.amazon.com.br/s?k=<q>&s=price-asc-rank`. Card
  `div[data-component-type="s-search-result"]` / `[data-asin]`; title `h2 a span`; price
  `.a-price .a-offscreen`; rating `span.a-icon-alt`. Seller only on detail page.
- **AliExpress** — `https://pt.aliexpress.com/w/wholesale-<kw>.html?SortType=price_asc`
  (`price_desc`, `total_tranpro_desc`). Card `a.search-card-item`; title = `[title]` attr;
  price `.multi--price-sale--*` (regex `R$`); ignore empty `cards2023_*`. Login + BR IP needed
  for correct **BRL price + freight/tax** ("Remessa Conforme").
- **Magazine Luiza** — `https://www.magazineluiza.com.br/busca/<term>/?page=N`; sort key ❓
  (capture live). **Read products from `<script id="__NEXT_DATA__">` JSON** (robust); DOM
  fallback `data-testid` (`product-card-container`, `price-value`) ❓. CEP affects freight.
- **Netshoes** — `https://www.netshoes.com.br/busca/<slug>?q=<term>&page=N`; sort key ❓
  (NOT VTEX). Selectors unconfirmed (bespoke). Best: **intercept the Elasticsearch `/api/` XHR**.
- **Centauro** — `https://www.centauro.com.br/busca?q=<term>&O=OrderByPriceASC`
  (`OrderByPriceDESC`). VTEX handles `.vtex-product-summary-2-x-*`,
  `.vtex-product-price-1-x-sellingPrice` (major version ❓). **Best: replay the Intelligent
  Search XHR** `…/api/io/_v/api/intelligent-search/product_search/…?query=<q>&sort=price:asc`
  with the logged-in browser's cookies (WAF guards it, so must come from the browser session).
- **Enjoei** — `https://www.enjoei.com.br/<slug>/s?q=<q>&o=<sort❓>&pg=N`; Vue empty shell → must
  render + scroll. Card = anchor `a[href^="/@"]` (seller = `@shop` segment). Best: **intercept
  internal `/api/` product-search XHR**.
- **OLX** — `https://www.olx.com.br/brasil?q=<q>`; `o=`=page, `ps=`=min price, `pe=`=max price;
  sort key ❓. **Parse `__NEXT_DATA__` (`props.pageProps` → ads array)** — far stabler than DOM.
  DataDome → keep human pacing; logged-in real Chromium on residential IP is the passing profile.

## 4. LLM extraction (DeepSeek V4-flash)

- **Model:** `deepseek-v4-flash`, `base_url=https://api.deepseek.com`, OpenAI-compatible.
  ⚠️ The old `deepseek-chat`/`deepseek-reasoner` aliases were **retired 2026-07-24** — update
  any config still using them.
- **Mode:** `response_format={"type":"json_object"}`, `temperature=0`. The word "json" MUST
  appear in the prompt + include a JSON example. Set `max_tokens` high enough to avoid mid-JSON
  truncation. No OpenAI `json_schema` on the standard endpoint; for hard guarantees use
  `strict:true` tool-calling on `https://api.deepseek.com/beta`. DeepSeek API is **text-only**
  in 2026 (no vision) — HTML→markdown is the only path (and is better for exact prices anyway).
- **Pre-processing pipeline** (65–90% token reduction):
  1. `extruct` JSON-LD/microdata → if `Product` nodes present, emit directly, **skip the LLM**.
  2. Else `selectolax`: strip `script/style/svg/noscript/nav/footer`, scope to the results
     container, serialize each card to `### CARD i\n<text>\nURL:…\nIMG:…` (the `href`/`src` that
     `.text()` drops). Do NOT use trafilatura/readability on grids — they discard product cards.
- **Reliability:** wrap with **Instructor + Pydantic** (`max_retries=3`, `Field(description=…)`),
  `tenacity` for network retries. **Deterministic BRL regex is authoritative for price** —
  never trust the model's arithmetic:
  `"R$ 1.299,90" → 1299.90` (dots=thousands, comma=decimal; or `babel.numbers.parse_decimal(v, "pt_BR")`).
  Dedupe by canonical URL, else `(title.lower(), price_brl)`. Handle JSON-mode empty-content
  edge case with one retry.
- **Cost/latency:** 20–50 cards/call (one search page). Keep the static prompt prefix
  (system+schema+few-shot) **byte-identical & first** to ride DeepSeek's automatic KV prefix
  cache (cache-hit input ≈ 2% of miss cost). ≈ **$0.0016 per search page**.

Normalized schema (every field nullable except `title`):
```json
{"store":"","title":"","price_brl":0.0,"original_price_brl":null,"url":"","seller":null,
 "rating":null,"reviews_count":null,"in_stock":null,"shipping_sp":null,"image":null}
```

## 5. Open WebUI integration

- **Native (agentic) tool-calling is the only supported mode** since v0.10.0 (old prompt-inject
  "Default" → renamed "Legacy", unsupported). Tools: `Tools` class, all methods `async`, **type
  hints on every arg** (they generate the JSON schema the model sees), sharp docstrings +
  `:param:` (that's how the model picks the tool).
- **⚠️ DeepSeek's native tool-calling is documented UNRELIABLE** (emits proprietary XML instead
  of JSON tool calls; worse on long chats / high temp). Since we can't route to a costlier
  model (user directive), mitigate on the cheap:
  - **Register the scraper as an OpenAPI tool server** (it's already FastAPI) — cleaner schemas,
    keeps scraper deps out of the Open WebUI image, better tool selection than in-process.
  - Keep shopping chats short, low `temperature` for tool turns.
  - Global tool server URL must be backend-reachable: `http://scraper:8090`.
- **UX:** `__event_emitter__` `status` events for progress ("Searching Mercado Livre…",
  `done:False/True`); `citation` events for clickable product links; set `self.citation=False`
  so auto-citations don't overwrite yours; one event per product with a distinct `source.name`
  (issue #17366 merges same-named citations).
- **External calls:** async `aiohttp` with explicit `ClientTimeout(total=…, connect=5)`, retry+
  backoff, **return errors as JSON `{"error","hint"}` — never raise**, compact flat JSON result.
  Keep `AIOHTTP_CLIENT_TIMEOUT` above the scraper worst case.

## 6. i3-1005G1 / 8 GB stack operations

- **Generation stays on DeepSeek** — no local LLM. This is what makes the box viable at all
  (2 cores can't run a useful local model).
- **Embeddings — DROP Ollama.** No GPU + 2 weak cores means a whole Ollama runtime for one
  embedder is dead weight. Use Open WebUI's built-in **SentenceTransformers `all-MiniLM-L6-v2`**
  (`RAG_EMBEDDING_ENGINE=sentence_transformers`, ~500 MB inside the OWUI process, CPU-fine for a
  personal Obsidian vault). This removes an entire container + `OLLAMA_KEEP_ALIVE` RAM pin.
  (DeepSeek has no embeddings endpoint, so cloud embeddings would need a separate provider/key —
  not worth it for a small vault.) Only keep Ollama if the user later wants a local generative
  model on better hardware.
- **Remove ALL nvidia/CUDA config** from compose (`deploy.resources` GPU block, `runtime: nvidia`)
  — no GPU exists; those lines break `docker compose up` on Mint.
- **Chromium/Docker:** `ipc: host` + `shm_size: "1gb"`, `mem_limit`/`memswap_limit` per service,
  host swapfile (`vm.swappiness=10`) as OOM cushion. Reuse ONE browser, fresh context per job,
  close promptly, **block images/fonts/media** (largest RAM+CPU+latency lever on a 2-core box),
  flags: `--no-sandbox --disable-gpu --disable-extensions --disable-features=site-per-process
  --js-flags=--max-old-space-size=256`. **Concurrency = 1** (queue in FastAPI); parallel browsers
  would thrash 2 cores.
- **Open WebUI trims:** `DATABASE_POOL_SIZE=8`, `DATABASE_SQLITE_PRAGMA_CACHE_SIZE=-2000`,
  `ENABLE_AUTOCOMPLETE_GENERATION=False`, `ENABLE_FOLLOW_UP_GENERATION=False`,
  `AUDIO_STT_ENGINE=webapi`, `ENABLE_IMAGE_GENERATION=False`. Point title/tag task model at
  DeepSeek, not local.

## 7. Caveats carried into the build

1. **No store selector was verified live** (research from a datacenter IP was blocked
   everywhere). Every selector + every ❓ sort param must be confirmed inside the real logged-in
   Chromium via DevTools before shipping an adapter. The Tier-2 LLM extraction exists precisely
   because hashed classes and mid-migration layouts (ML poly, VTEX majors) will rot.
2. **Mercado Livre official API is closed for search** with an app-only token (403 since
   April 2025) — do not design around it; scrape ML.
3. **Amazon PA-API shuts down 2026-05-15** and is affiliate-gated / closed to new customers —
   not a data source; scrape Amazon (logged-out, gently).
4. **DeepSeek native tool-calling is the reliability risk** — the whole flow depends on
   V4-flash reliably invoking the search tool. OpenAPI tool server + short/low-temp chats is
   the chosen mitigation; validate it early with a smoke test.

## 8. Source index

Browser stealth & sessions: Patchright (github.com/Kaliiiiiiiiii-Vinyzu/patchright), 2026
anti-detect benchmark (dev.to/ianlpaterson), Playwright auth/docker docs, DataDome/Cloudflare
mechanics (scrapfly, tendem.ai, scrapingbee, scrapingant). Per-store: ML developers docs +
ReclameAqui 403 reports, Amazon PA-API deprecation (affiliate-program.amazon.com), AliExpress
openservice + scrapfly, VTEX Intelligent Search docs, OLX (piloterr/apify), DataDome bypass
(zenrows/scrapfly). Extraction: DeepSeek api-docs (json_mode, tool_calls, pricing, kv_cache),
extruct, Instructor+Pydantic, babel. Open WebUI: docs.openwebui.com tools/development +
performance, PR #3615, issue #17366, Playwright docker memory. (Full URL list in the four
source blocks of the research-track outputs.)

## 9. Efficiency — token + CPU reduction (recent techniques)

Goal: minimize DeepSeek tokens AND spare the 2-core CPU, without hurting precision. The tiering
in §3/§4 already does the heavy lifting; these push it further. Ordered by impact.

1. **Deterministic-first, LLM-last (make the LLM the exception, not the default).**
   The LLM should run on the *minority* of pages. Order of attempt per page:
   - **Tier-0 embedded JSON / internal XHR** (`__NEXT_DATA__` on OLX+Magalu, `window.runParams`
     on AliExpress, VTEX Intelligent Search on Centauro, internal `/api/` on Netshoes+Enjoei) —
     parsed with plain `json`, **zero LLM tokens**. Covers ~5 of 8 stores.
   - **Tier-1 `extruct` JSON-LD/microdata** — zero LLM tokens.
   - **Tier-2 LLM** only when 0–1 above yield nothing (mainly ML DOM + odd Amazon cards).
   Net effect: steady-state token spend approaches zero; the LLM is a fallback + a repair tool.

2. **Self-healing selector cache (synthesize-once, replay-deterministically).**
   The recent codegen-scraper pattern (à la Kadoa/Reworkd/Skyvern 2025-26): the FIRST time a
   store layout is seen, the LLM extracts AND emits a reusable **extraction rule** (CSS/XPath/
   JSONPath per field). Cache the rule keyed by `store + layout_fingerprint`. Subsequent pages
   run the cached rule via `selectolax` with **no LLM call**. Re-synthesize only when the rule
   breaks. This directly neutralizes the §7 caveat (hashed classes / ML poly / VTEX majors rot)
   — the system heals itself instead of silently returning nulls.

3. **Drift detection → targeted re-synthesis.** Cheap `layout_fingerprint` = hash of the sorted
   set of class names / `data-testid`s in the results container. On mismatch, or when a batch's
   field-null-rate spikes past a threshold, invalidate the cached rule and re-run Tier-2 LLM
   once to regenerate it. Only pay LLM tokens exactly when a layout actually changes.

4. **Field-delta extraction.** When Tier-0/1 produce a partial record (e.g. JSON-LD gives title
   + price but not seller/shipping), send the LLM ONLY the missing fields + the minimal card
   slice — never re-extract fields already obtained. Shrinks both input and output tokens.

5. **Result cache with short TTL + live verify.** Cache `(store, normalized_query, sort)` →
   results for a short TTL (~30–60 min) so repeated/refined queries in one session cost nothing.
   Prices go stale fast, so the **verify pass (open top-N product pages) always runs live** and
   overrides cached prices for the shortlist. Cache the long tail, verify the head.

6. **`curl_cffi` before launching Chromium (CPU win as much as token win).** For any store whose
   data is in the initial HTML / a JSON endpoint reachable with the profile's cookies, fetch via
   `curl_cffi` (real-browser TLS impersonation) — **no Chromium process at all**. On a 2-core
   i3 that is the single biggest CPU saver. Escalate to the browser only on block/empty. Candidates
   to test: Centauro VTEX API, OLX/Magalu `__NEXT_DATA__` (if not JS-gated behind the WAF).

7. **DeepSeek automatic KV prefix cache** (§4) — keep the system+schema+few-shot prefix
   byte-identical and first; cache-hit input bills at ~2% of miss. Also consider batching a store's
   pages within the ~1 h cache window.

8. **Extraction-result cache keyed by HTML hash.** If a re-fetched page's cleaned-HTML hash is
   unchanged, replay the last extraction result — skip the LLM entirely.

Combined, the LLM runs mainly (a) the first time a store layout is seen, and (b) when a layout
drifts. Everyday queries are deterministic JSON/selector parsing + a live verify pass — cheap in
tokens and light on the CPU, while precision stays high because rules are regenerated on drift.

## 10. LAN deployment (Mint host, accessed from other devices)

- **Bind + reach:** all services run via `docker compose` on the Mint box. Open WebUI already
  publishes `3000:8080`; reach it from the work laptop at `http://<mint-lan-ip>:3000`. For a
  stable name, use mDNS — Mint ships Avahi, so `http://<hostname>.local:3000` works LAN-wide
  with no DNS setup.
- **The public/cloud artifacts do NOT apply here:** `terraform/` (GCP VM) and `nginx/openwebui.conf`
  (public domain + Let's Encrypt) target a cloud deploy. For a home-LAN box, skip both. If HTTPS
  on the LAN is wanted (some browsers gate features to secure contexts), use **`mkcert`** to mint
  a locally-trusted cert for `<hostname>.local` and put a minimal nginx/Caddy in front — optional.
- **Auth stays ON.** `WEBUI_AUTH=True` is already set — keep it, since the UI is reachable by any
  device on the LAN. Do not expose port 3000 beyond the LAN (no router port-forward).
- **Firewall:** Mint's `ufw` is off by default; if enabled, allow `3000/tcp` from the LAN subnet.
  Internal service ports (scraper 8090, searxng 8080, embeddings) need not be published to the
  host at all — keep them on the compose network; only Open WebUI's 3000 is user-facing.
- **Scraper reachability:** Open WebUI → scraper over the compose network (`http://scraper:8090`);
  the OpenAPI tool server registered as a **Global** server (backend-reachable), not User.
- **Autostart:** `restart: always` (already set) + Docker enabled at boot means the stack comes
  back after a reboot/power blip unattended — right for a headless-ish always-on home box.
