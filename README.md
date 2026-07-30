# Busca — precise product search across Brazilian marketplaces

Self-hosted search that ranks by **total landed cost** (item + shipping), across several
Brazilian marketplaces, with an agent chat beside the results. Replaces the previous Open
WebUI + Python scraper stack.

Design: [`docs/superpowers/specs/2026-07-30-product-search-rewrite-design.md`](docs/superpowers/specs/2026-07-30-product-search-rewrite-design.md).

---

## What you need to do

Three things need a human. Everything else runs on its own.

**1. Put your keys in `.env`** (copy `.env.example`). The app searches fine without any
key; only the chat pane needs `ANTHROPIC_API_KEY`.

**2. Log in to the stores you want.** Two ways, both open a real browser window on the
machine's screen for you to drive.

*From the app* — click a store chip in the health strip. A window opens, a banner appears
with **terminei** / **cancelar**, you do whatever the store asks, and press terminei. A store
that is blocked shows **resolver** on its chip and the same button clears its CAPTCHA. This
works with the app open on your phone: the window appears on the box, the buttons are wherever
you are.

*From a terminal* — a menu of every store with its current state:

```bash
pnpm login                  # menu: pick numbers, "faltando", "vermelhos" or "todos"
pnpm login mercadolivre     # straight to one store
pnpm unblock centauro       # same window, for clearing a CAPTCHA
```

Either way the outcome is verified rather than assumed: a login is confirmed against the
store's own logged-in marker, and an unblock by re-loading a search page and checking it is
not still a challenge. If it did not work it says so.

Nothing about the login is automated, deliberately: it cannot be done reliably, and a
human-paced first session is the least suspicious thing an account can do. A store that
needs a session and does not have one reports `no_session` and stays red rather than
scraping logged out and returning prices that look right and are not.

**Never log in to Amazon.** It is scraped logged out on purpose — highest account-ban risk
of the set, and it answers fine anonymously. Both the button and the CLI refuse.

**3. Set the Caddy password** before exposing anything:

```bash
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'your-password'
# put the hash in BASIC_AUTH_HASH in .env
```

---

## Running it

```bash
pnpm install
pnpm db:migrate
pnpm worker          # owns Chrome, drains the queue          (terminal 1)
pnpm web             # the interface on http://localhost:3000 (terminal 2)
```

Or the whole thing in containers, which is how it is meant to run on the Mint box:

```bash
docker compose up -d --build
# http://<box>:8080  — LAN and Tailscale only
```

### Commands

| Command | What it does |
|---|---|
| `pnpm test` | Fixture goldens, conformance suite, unit tests. Offline, seconds. |
| `pnpm typecheck` | Whole workspace. |
| `pnpm verify:stores` | Hits every store **live** and prints the truth. Non-zero exit if any store with an adapter is not ok. |
| `pnpm verify:stores kabum amazon` | Same, for a subset. |
| `pnpm login` | Menu of every store and its session state; opens a browser window to log in. |
| `pnpm unblock <store>` | Same window, for solving a CAPTCHA by hand. |
| `pnpm data:reconcile` | Re-apply current adapter rules to stored rows; clear the result cache. |
| `pnpm fixtures:record <store> "<query>"` | Record a live capture plus its golden. |
| `pnpm fixtures:regold` | Recompute goldens from committed captures, no network. Review the diff. |

---

## Store status

Verified live from a residential Brazilian IP. Counts are what the adapter actually
returned, not what it should return.

| Store | Transport | Session | Verified live | Fixture |
|---|---|---|---|---|
| Amazon BR | http | **never** — logged out on purpose | 15–46 products | 15 |
| KaBuM! | http | optional | 60 products | 60 |
| Americanas | browser | optional | 24 products | 24 |
| OLX | browser | optional | 50 products | 50 |
| Enjoei | browser + scroll | optional | 35 products | 35 |
| Centauro | browser | optional | 28 products, then blocked after repeated visits | 28 |
| Mercado Livre | browser | optional | 55 products, intermittently captcha-walled | 55 |

### The 70-probe audit

`pnpm audit:stores` ran all seven stores against ten deliberately varied queries — trainers,
an NVMe SSD, an espresso machine, JBL headphones, a gaming chair, an iPhone, a 29" bicycle,
a frost-free fridge, a black t-shirt, a 4.5 L pressure cooker — checking four things per
probe: does the store answer the question, are the results plausible, does each field parse,
and does the price we report appear on the live product page.

**60 of 70 probes returned results; the ten failures were all Centauro, blocked throughout.**
2331 listings parsed with URLs on the right host 100% of the time and no duplicates
surviving dedupe. Cross-store medians line up the way a shopper would expect — for
"iphone 15 128gb", Mercado Livre R$ 2.899 < OLX R$ 3.100 < Enjoei R$ 3.500 < KaBuM! R$ 3.569
< Amazon and Americanas R$ 4.599 — which is the strongest single signal that seven
independent parsers are all reading real prices.

Ground truth, re-run after the audit's own reporting was corrected: **no wrong prices.**
Sampled listings were opened live and the parsed price found verbatim on the page. Four
could not be checked at all rather than checked and failed — Mercado Livre answers a product
page with `200 OK` and a redirect to its `account-verification` wall, and Enjoei renders
product pages client-side so the HTML carries no price to compare against. The audit now
says "could not verify" for those instead of reporting a defect it did not find.

Two stores answer a query with more than the query asked for, and both are the store's own
search engine rather than a parse fault. Americanas answers "tenis vans half cab 40" with a
table-tennis kit, a VANS gift card and Hot Wheels toys; KaBuM! answers "geladeira frost free"
with its whole refrigeration category, cervejeiras and frigobares included. Every one of
those cards is genuinely inside the store's results container — verified by counting cards
inside and outside the gallery on a saved capture. Results are now filtered against the query
before display, with the hidden count shown.

The last full `pnpm verify:stores` run — after a day of repeatedly hitting these stores from
one residential IP — reported **5 of 7 ok**, with Centauro `blocked` and Mercado Livre
`challenge`. Both had returned full result sets earlier the same day, and both recovered
later: the final UI check has Mercado Livre answering again. That is the system working as
designed rather than a defect — each was red with a typed reason and the action that
resolves it, and pacing escalated Mercado Livre to `hot` on its own.

Every one of the seven has a committed fixture, so all seven parsers are covered by the
offline golden suite regardless of whether a store is currently letting us in.

**Not implemented yet:** `magalu`, `casasbahia`, `netshoes`, `shopee`, `aliexpress`. Every
one of them blocked this IP and profile at the time of writing — Magazine Luiza and Casas
Bahia serve a Radware interstitial, Netshoes returns `Access Denied`, AliExpress serves a
CAPTCHA, and Shopee renders a shell whose results arrive over an API that needs signed
parameters. They are reported as `not_implemented` in the health strip rather than hidden.
Adding one is a single file in `packages/stores/src/stores/` plus a recorded fixture; the
conformance suite generates its tests automatically.

**Mercado Livre** is the interesting case: it renders results for a logged-out browser, and
then starts serving `/captcha/wall` after repeated visits. Its parser is verified against a
real 60-card page. Seeding a login is the fix, and pacing already backs off on its own.

---

## How it works

```
apps/web      Next.js. Results pane + chat pane. Reads SQLite, enqueues jobs, never scrapes.
apps/worker   Owns Chrome. Drains the queue: 4 HTTP jobs in parallel, exactly 1 browser job.
packages/
  schema      Zod types + parseBrl, the only thing allowed to interpret a price.
  stores      Declarative store adapters and four explicit read strategies.
  scrape      HTTP-first transport, escalating to real Chrome. Pacing, heat, cookie jar.
  match       Cross-store grouping and ranking by total landed cost.
  db          Drizzle schema over SQLite; idempotent DDL.
  llm         Provider routing: Claude for agents, DeepSeek for bulk text.
  agents      Four agents as code.
fixtures/     Committed captures + goldens, one directory per store.
```

### The ideas that matter

**A store is either working or it is red.** Every fetch is measured against the store's
declared `expect` — a minimum result count, required fields, and a query-relevance floor.
Thin or wrong output is `broken` with a typed reason (`challenge`, `session_expired`,
`layout_changed`, `irrelevant_results`, …), and every reason maps to exactly one action
shown in the UI. The previous stack silently escalated to an LLM when a parser broke, so a
broken store looked like an empty market.

**No LLM in the read path.** Products come from `apiReplay`, `embeddedJson`, `selectors` or
`jsonLd` — declared per store, deterministic, zero tokens. The repair agent works offline
from a saved capture and proposes a patch for review; it never edits an adapter itself.

**Fast by default, slow only when earned.** HTTP first (~200–600 ms), escalating to a
browser only on a challenge or an unrendered page. Pacing is elapsed-time based, so a store
untouched for five minutes waits zero, and each store carries a `heat` level that rises
only after that store actually pushes back.

**Cheapest means cheapest to you.** Ranking is item + shipping. Unknown shipping stays
unknown and is shown as such — a store that hides freight until checkout must not be
ranked as cheapest.

---

## Testing

Three layers, as designed:

1. **Fixture goldens** — every committed capture is replayed through its adapter and
   compared field for field. Readers are pure, so this is exact and offline. A parser
   change that quietly drops a field shows up as a golden diff in review.
2. **Conformance suite** — generated over the registry: URL shapes, pt-BR encoding,
   pagination, required-field sanity, session/marker consistency, fixture freshness. Adding
   a store gets its tests for free.
3. **Live smoke** — `pnpm verify:stores` runs through the same pacing, heat, session and
   transport machinery as real traffic, and includes a **two-query distinctness check**:
   it asks something unrelated and requires a different answer. That is what catches a
   search URL silently redirecting to a homepage, which no relevance threshold can.

Plus a drift monitor: every real search feeds a rolling window per store, and sustained
degradation raises one alert and queues a repair job.

### Things that only showed up by running it

Kept here because each one is a trap that looks fine in code review:

- **KaBuM!'s `?query=` URL** returns HTTP 200 and silently redirects to the homepage, whose
  embedded JSON holds a promotions carousel. Reading it returned 15 well-formed, entirely
  irrelevant products for *every* query, and the store reported healthy. The relevance gate
  and the distinctness check both exist because of this.
- **Amazon's Akamai interstitial** is a 200 with a meta refresh and a `bm-verify` token. It
  read as `layout_changed`, which would have dispatched the repair agent at a parser that
  was working perfectly.
- **Mercado Livre's captcha wall** is a 75 KB fully-styled page whose only tell is the URL.
- **A bare `/captcha/` marker** classified a healthy 1 MB Centauro results page as blocked,
  because it carries a reCAPTCHA script for its login form.
- **Headless real Chrome** is 403'd by OLX and Centauro where headful passes; and a headed
  browser reporting a *forced* viewport is itself a signal, so viewport is `null` when headed.
- **Amazon sponsored placements** ranked as the cheapest offers — for "ssd 1tb nvme" the top
  results were phone cases and heatsinks.
- **Mercado Livre links promoted cards through a click tracker** with no stable product
  identity, so listing URLs are rebuilt from the MLB item id; otherwise price history and
  dedupe would key on an opaque redirect.

---

## Security

- `profiles/` holds live logged-in marketplace sessions. Treated as secret material:
  gitignored, never copied into an image, never mounted into the web service, and excluded
  from any backup that leaves the box.
- Nothing is published to the public internet. LAN plus Tailscale, single password.
- `.env` holds the keys and is gitignored. `.env.example` is the template.
- The web service has no Chrome and no profiles mount: it cannot scrape even if compromised.

## Known gaps

- Five stores have no adapter yet (above).
- The chat pane needs `ANTHROPIC_API_KEY`; without it the agent replies saying so, and
  search is unaffected.
- Shipping is only known where a store states it in its search results; per-CEP freight
  quotes per listing are not implemented, so many rows show "frete a confirmar".
- The repair agent proposes a diagnosis and patch into the alerts inbox; applying it is a
  manual edit, on purpose.
- The old Python stack (`scraper/`, `open-webui/`) and the unused GCP artifacts
  (`terraform/`, `nginx/`, `scripts/migrate-to-gcloud.sh`) are still in the tree. The
  previous `docker-compose.yml` is preserved as `docker-compose.openwebui.yml.bak`. They
  are superseded and safe to delete once the remaining five stores land.
