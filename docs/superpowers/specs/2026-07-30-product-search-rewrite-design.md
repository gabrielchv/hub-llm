# Brazilian Product Search — Rewrite Design

Date: 2026-07-30
Status: approved design, not yet implemented
Supersedes: the Open WebUI + Python scraper stack described in `CLAUDE.md` and
`docs/research/product-search-powerhouse.md`

## 1. Purpose

Precise product search across 12 Brazilian marketplaces, with a self-hosted web app
that replaces Open WebUI. Every marketplace must be provably working, and every
setting — including which agents exist — must be a code change in this repo.

Non-goals: cloud deployment, public internet exposure, multi-user support,
maximal scraping throughput.

## 2. What is wrong with the current stack

Established by reading `scraper/*.py` and `open-webui/tools/*.py`:

- Every selector, sort token, and JSON path in `scraper/stores.py` is
  self-declared UNVERIFIED against a live DOM. No store is proven to work.
- No tests, no fixtures, no per-store contract.
- The tiered extraction ladder escalates silently when a tier returns thin
  results, so a broken adapter looks like "no products found" rather than a
  failure. Failure is indistinguishable from an empty market.
- Open WebUI wiring is manual: tools are pasted into the UI by hand and the tool
  server is registered by hand. Nothing is config-as-code.
- One shared persistent Chrome context is closed and relaunched per store, so a
  multi-store search pays a full browser boot per store.
- The product schema is defined twice (Python Pydantic and the Open WebUI tools),
  and drifts.

## 3. Decisions

| Decision | Choice |
|---|---|
| Interface | Hybrid self-hosted web app: structured results pane + agent chat pane |
| Stack | TypeScript end-to-end, pnpm monorepo |
| Stores in v1 | 12 (list in §5) |
| Testing | Fixtures + conformance suite + scheduled live smoke + continuous drift monitor |
| Parser failure | Fail loud; LLM repairs offline against a saved capture, patch reviewed by a human |
| Agents | search-strategist, product-analyst, watchdog, store-medic |
| Models | Claude Opus 5 (`claude-opus-5`) for agents and repair; DeepSeek for bulk post-parse text work |
| Persistence | SQLite via Drizzle |
| Access | LAN + Tailscale, single-user login |
| Alerts | In-app inbox only |
| Speed | Fast by default; slow only per-store after the store pushes back |

## 4. Architecture

pnpm monorepo. SQLite is both the database and the job queue.

```
packages/
  schema/     Zod types shared by every layer: Product, StoreId, SearchSpec,
              StoreHealth, Job, Verdict. Single source of truth for shape + parse.
  db/         Drizzle schema + migrations.
  stores/     One file per marketplace. Declarative adapters. Pure data +
              pure functions: no browser, no network, no clock.
  scrape/     Transport layer (http + browser), session manager, capture types.
  llm/        Provider clients and per-task routing.
  agents/     Agent definitions and their Zod-typed tools.
apps/
  web/        Next.js. Results pane, chat pane, store-health strip, SSE progress.
  worker/     Queue drainer. Owns Chrome. Runs scheduler ticks.
fixtures/     Per-store recorded captures + golden parsed output. Versioned.
config/       agents.ts, stores.ts, llm.ts, app.ts — Zod-validated at boot.
```

`apps/worker` is the only process permitted to touch Chrome, so browser
concurrency 1 is enforced by process topology rather than by a lock that shared
code can forget to take.

### Data flow

1. `web` enqueues one job per store for a search.
2. `worker` claims jobs — a pool of 4 for HTTP-transport jobs, a single
   serialized slot for browser-transport jobs — using a lease with heartbeat so a
   crash does not strand a job.
3. Each job captures raw data, runs the store's pure `read` function, and writes
   `products`, `price_history`, and a `store_health` row.
4. `web` streams per-store completion over SSE, then ranks and dedupes across
   stores.
5. Agents read the same tables through typed tools.

## 5. Store adapter contract

Each store declares how it is read. A fetch either meets the declared
expectation or the store is marked broken.

```ts
export const magalu = defineStore({
  id: 'magalu',
  label: 'Magazine Luiza',
  session: 'optional',            // 'required' | 'optional' | 'never'
  transport: ['http', 'browser'], // try http, escalate on challenge
  search: ({ query, page }) =>
    `https://www.magazineluiza.com.br/busca/${enc(query)}/?page=${page}`,
  ready: '[data-testid="product-list"]',
  read: embeddedJson({
    source: '__NEXT_DATA__',
    at: 'props.pageProps.data.search.products',
    map: { title: 'title', priceBrl: 'price.bestPrice', url: 'path', image: 'image' },
  }),
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
})
```

### Read strategies (all deterministic, zero tokens)

| Strategy | Use |
|---|---|
| `apiReplay` | the store's own search endpoint, called with the session's cookies so its WAF passes |
| `embeddedJson` | `__NEXT_DATA__` / `window.runParams` at a declared path — never a deep heuristic search |
| `selectors` | card selector plus per-field selector/attribute |
| `jsonLd` | schema.org Product nodes |

A store may declare one fallback: `read: [primary, fallback]`. Both are
explicit. **There is no LLM in the read path.**

### Health verdict

Every fetch produces a verdict computed from `expect`:

- `ok` — at least `minResults` products, all `required` fields present
- `degraded` — products present, some required field null above threshold
- `broken` — below `minResults`, or `ready` never matched, or transport failed

A broken store is red in the UI and carries a typed reason
(`no_session`, `session_expired`, `challenge`, `layout_changed`, `timeout`,
`http_error`). The other 11 stores still return results.

### Purity

`read` operates on `RawCapture { html, json, url, storeId, capturedAt }` and
returns `ParseResult { products, verdict, diagnostics }`. No I/O. This is what
makes fixture tests trivial and lets store-medic prove a fix offline.

### Invariants carried over from the current codebase

- `parseBrl` in `packages/schema` is the only authority on price. pt-BR
  convention: dot = thousands, comma = decimal. Re-applied at normalize
  regardless of which strategy produced the value, and never trusted from an LLM.
- Images, media, and fonts are route-aborted in the browser transport. Largest
  CPU/RAM lever on a 2-core box.

### The 12 stores

| Store | Session | Primary read | Notes |
|---|---|---|---|
| Mercado Livre | required | `selectors` | two coexisting layouts; sort is a path segment |
| Amazon BR | **never** | `selectors` | scraped logged out on purpose — highest account-ban risk |
| Magazine Luiza | optional | `embeddedJson` | Next.js `__NEXT_DATA__` |
| Americanas | optional | `embeddedJson` | |
| Casas Bahia | optional | `embeddedJson` | |
| Shopee | required | `apiReplay` | internal search API, session required for BRL + freight |
| AliExpress | required | `embeddedJson` | `window.runParams`; session + BR IP for correct BRL |
| Netshoes | required | `apiReplay` | internal `/api` search |
| Centauro | required | `apiReplay` | VTEX Intelligent Search, replayed from the logged-in session |
| Kabum | optional | `embeddedJson` | |
| Enjoei | required | `selectors` | Vue CSR, needs render + scroll — browser transport |
| OLX | optional | `embeddedJson` | Next.js `__NEXT_DATA__` |

Store list, session requirement, and read strategy live in `packages/stores`;
the table above is documentation, not the source of truth.

## 6. Transport, pacing, and session layer

### HTTP first, browser on escalation

Each adapter declares `transport`. The HTTP path issues a request with
impersonated TLS and headers plus cookies borrowed from the store's browser
profile: roughly 200–600 ms per page, no Chrome boot. The browser path is
entered when the HTTP attempt returns a challenge, a 403, or a body that fails
`expect`. Cookies flow one direction only: the browser profile is authoritative,
HTTP borrows from it.

### Parallelism

Browser concurrency 1 is a browser constraint, not a global one. HTTP-transport
jobs run in a pool (default 4); browser-transport jobs run in a single
serialized slot. A 12-store search where 9 stores answer over HTTP takes about
as long as the 3 browser stores, not the sum of all 12.

### Warm context and store ordering

The browser context stays open for a `keepAlive` window (default 90 s) and jobs
are ordered by store, so a multi-store search visits each store's persistent
context once instead of rebooting Chrome per store.

### Pacing is elapsed-time-based and escalates only on evidence

Delay is `max(0, minGap - timeSinceLastHit[store])` — a store untouched for five
minutes waits zero. `minGap` comes from a live `heat` level persisted per store:

| Heat | Min gap | Enters when | Leaves when |
|---|---|---|---|
| `cool` | 0.5–1.5 s | default for every store | — |
| `warm` | 3–8 s | one soft signal: challenge page, 429, or empty-but-200 | 20 consecutive clean requests |
| `hot` | 20–60 s | repeated signals, CAPTCHA, or 403 | 1 hour clean |

Amazon starts at `warm`; every other store starts `cool`. Gaps are jittered.
The browser transport also performs mouse movement and variable scroll before
capture. No fingerprint spoofing: real Chrome, real residential IP, behavioral
pacing — behavioral velocity is the dominant ban risk, not fingerprint.

### Caching

Search results are cached by `store|query|page` with a 30-minute TTL. Only the
top-N shortlist is re-fetched live for a price check: cache the tail, verify the
head.

### Login seeding

One command per store, headful, on a machine with a screen:

```bash
pnpm seed:login mercadolivre
```

Opens the store's login page in the persistent profile under
`profiles/<store>/`, waits for the login to be completed by hand (2FA and
CAPTCHA included), verifies by loading a logged-in-only URL, and records
`sessions.<store>.seededAt`.

A `session: 'required'` store with no seeded profile is reported `broken` with
reason `no_session` — it is never silently scraped logged out, because that
returns plausible but wrong prices.

### Session decay detection

Adapters that require a session declare a `loggedInMarker` — an element present
only when authenticated. Marker absent means the store goes red with reason
`session_expired` and the UI names the store to re-seed.

## 7. Test strategy

### Layer 1 — fixture golden tests (every edit, offline)

```bash
pnpm fixtures:record magalu "vans half cab 40"
pnpm test
```

A fixture is a `RawCapture` JSON with cookies, auth headers, and account
identifiers scrubbed on write. Because `read` is pure, the test is
`read(capture)` deep-equals the golden. Golden updates land as reviewable git
diffs, so a parser change that silently drops a field appears as a diff.

### Layer 2 — conformance suite (auto-generated per store)

Every adapter in the registry is fed the same generated checks:

- search URL is absolute and correctly encodes pt-BR queries
- `expect.required` is a subset of `Product`'s fields
- store ids are unique
- `session: 'required'` implies a `loggedInMarker`
- a fixture exists and is younger than 90 days

Adding a store therefore gets its tests for free.

### Layer 3 — live smoke (scheduled nightly and on demand)

```bash
pnpm verify:stores            # all 12, live
pnpm verify:stores magalu ml  # subset
```

Runs as queue jobs, so it uses the same pacing, heat, session, and transport
machinery as real traffic. Per store it records verdict, result count, per-field
null-rate, latency, transport used, and heat, into `store_health`.

### Drift monitor (continuous)

Every real user search already produces a verdict. A rolling window per store
(last 20 fetches) watches result count and null-rate; sustained degradation
flips the store to `degraded` or `broken`, raises an in-app alert, and enqueues a
store-medic job. Rot is caught by ordinary use, not only by the nightly run.

### Deterministic unit coverage

`parseBrl` against a pt-BR corpus (`1.299,90`, `R$ 89,90`, `12x de 49,90`,
`1299`), cross-store product matching, canonical-URL dedupe, and ranking with
shipping included.

### Acceptance gate

"Every marketplace works" means: `pnpm verify:stores` is green for all 12, each
returning at least `minResults` real products carrying title, price, and URL,
and each with a committed fixture.

## 8. Agents

`packages/agents`. One file per agent; adding or changing one is a code edit.

```ts
export const searchStrategist = defineAgent({
  id: 'search-strategist',
  model: 'claude-opus-5',
  effort: 'medium',
  thinking: 'adaptive',
  system: prompt`...`,
  tools: [searchStores, readResults, priceHistory, shippingQuote],
})
```

Tools are Zod-typed over `packages/schema` and registered with `betaZodTool`,
driven by the Anthropic SDK's tool runner (`client.beta.messages.toolRunner`), so
the agent loop, retries, and streaming belong to the SDK. Tool results are
structured data, never prose.

| Agent | Model | Responsibility |
|---|---|---|
| search-strategist | `claude-opus-5`, medium effort | vague ask to per-store queries; store selection; cross-store product matching; ranking by total landed cost |
| product-analyst | `claude-opus-5`, high effort | shortlist deep dive: specs, seller reputation, review reading, fake/suspicious-seller flags, verdict with citations |
| watchdog | `claude-opus-5`, low effort | runs saved searches on schedule, writes price history, raises in-app alerts on drops and restocks |
| store-medic | `claude-opus-5`, high effort | on a red store, reads the saved capture, proposes an adapter diff, runs the fixture test, emits a patch for review |

Bulk work never touches Claude: query rewriting, title normalization, and
post-parse text cleanup route to DeepSeek through `packages/llm`. All of this
runs *after* a deterministic `read` has produced products — it never participates
in extraction itself, and it never touches price (see the `parseBrl` invariant in
§5). Routing is a table in `config/llm.ts`, so changing a task's provider is one
line.

store-medic is the only agent that writes code and it cannot self-merge. It runs
offline against a saved capture, must produce a passing fixture test, and emits a
patch plus diff. The store stays red until a human accepts.

## 9. Interface

Next.js App Router, one page, two panes, light and dark.

Left (results): query bar; store-health strip of 12 chips (green/amber/red,
click for reason and last-verified time); product grid showing price, store,
seller, shipping to the configured CEP, total, and a verdict badge
(`verified 2m ago` / `cached 20m` / `unverified`); filters for price range,
stores, new vs used, free shipping; sort by total landed cost; per-product price
sparkline; watch button.

Right (chat): streamed agent conversation. Tool calls render as compact status
lines ("searched 9 stores · 47 results · magalu red"), not raw JSON. An agent
reply can pin a product set into the left pane.

Progress is live over SSE from the job queue: each store appears as it finishes.

Alerts inbox: badge plus list — price drops, restocks, store went red,
store-medic patch ready for review.

## 10. Data model and ranking

Drizzle/SQLite tables:

- `products` — one row per store listing, canonical URL, store, title, price,
  shipping, seller, condition, image, last verified, source strategy
- `price_history` — append-only: product, price, shipping, timestamp, verdict
- `searches` — query, stores requested, timing, result counts
- `jobs` — type, payload, status, lease, attempts, error
- `store_health` — per fetch: verdict, counts, per-field null-rate, latency,
  transport, heat, reason
- `watches` — saved searches and watched products with alert thresholds
- `parsers` — adapter version and fixture hash per store
- `alerts` — type, payload, read state
- `matches` — cached cross-store product match decisions with reasons

Cross-store matching is deterministic first, agent second: canonical URL, then
model code extracted from the title (for example `VN0A38IPQA6`), then normalized
title plus brand plus price proximity. Ambiguous clusters go to
search-strategist, whose decision is cached in `matches` so the same pair is not
re-judged.

Ranking key is total landed cost — item price plus shipping to the configured
CEP. Missing shipping is displayed as unknown and never treated as zero.

## 11. Failure handling

- A failing store goes red with a typed reason; the other 11 still return.
  A silent empty result set is never produced.
- A crashed job's lease expires; the job is retried up to 3 times with backoff,
  then parked as `failed` with its capture retained for store-medic.
- An LLM failure surfaces in the chat pane. Scraping and results are unaffected,
  because no LLM sits in the read path.
- Every error surfaced in the UI states what happened, which store, and the one
  action that fixes it: re-seed session, accept patch, or retry.

## 12. Security and deployment

- Docker Compose on the Mint box: `web`, `worker`, and `caddy` for TLS and
  single-user passkey/password auth. SQLite on a bind mount, nightly file backup.
- Reachable over LAN and Tailscale. Nothing is published to the public internet
  and no ports are forwarded.
- `profiles/` holds live marketplace sessions and is treated as secret material:
  gitignored, mode `0700`, excluded from any backup that leaves the box, and
  never mounted into `web`.
- Secrets live in `.env`: Anthropic key, DeepSeek key, auth secret, CEP. Never
  committed.
- `terraform/`, `nginx/openwebui.conf`, and `scripts/migrate-to-gcloud.sh` are
  deleted. The residential Brazilian IP is why scraping works, so the cloud path
  is dead by design.

## 13. Build order

1. `schema`, `db`, the store adapter contract, the conformance suite, and the
   fixture harness.
2. Two stores end to end — Magazine Luiza (`embeddedJson`) and Mercado Livre
   (`selectors` + session) — proving both read paths and the health mechanism.
3. `worker`: queue, leases, transport escalation, heat, pacing.
4. The remaining 10 stores, one small change each; a committed fixture and a
   green live smoke are required to merge.
5. `web`: results pane, SSE progress, store-health strip.
6. `agents` and the chat pane; watchdog scheduling.
7. store-medic, drift monitor, alerts inbox.

## 14. Migration

The Python `scraper/` package and `open-webui/` tools are removed once step 4
completes for all 12 stores. `docker-compose.yml` is replaced; SearXNG is
dropped, since deterministic store adapters cover search and the
`network_mode: host` quirk goes away with it. `.env` keys are carried over and
extended with the Anthropic key and CEP. `docs/research/` is retained as design
history.
