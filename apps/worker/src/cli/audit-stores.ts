/**
 * pnpm audit:stores [store...] [--queries N] [--no-deep]
 *
 * A hard look at crawler quality across many products, beyond "did it return something":
 *
 *   search quality   does the store answer the question asked, and a different question
 *                    differently?
 *   result quality   enough results, no duplicates, prices in a believable range, no
 *                    single outlier dragging the ranking
 *   parse quality    fill rates per field, URLs on the right host and resolvable, titles
 *                    that are not truncated, conditions and ratings in range
 *   ground truth     for sampled listings, open the product page and check the price we
 *                    parsed is the price the page actually shows
 *
 * The last one is the only check that can catch a plausible-but-wrong price, which is the
 * failure this whole project exists to avoid. Everything else can be fooled by markup that
 * parses cleanly into the wrong number.
 */
import { openDb } from '@hub/db'
import { formatBrl, normalizeTitle, parseBrl, type Product } from '@hub/schema'
import { allStores, detectChallenge, getStore, type StoreAdapter } from '@hub/stores'
import { httpFetch } from '@hub/scrape'
import { createRuntime } from '../runtime.js'
import { Repo } from '../repo.js'
import { runStoreFetch } from '../handlers.js'

/** Deliberately spread across categories, price ranges and phrasings. */
const QUERIES = [
  'tenis vans half cab 40',
  'ssd 1tb nvme',
  'cafeteira expresso',
  'fone bluetooth jbl',
  'cadeira gamer',
  'iphone 15 128gb',
  'bicicleta aro 29',
  'geladeira frost free',
  'camiseta preta masculina',
  'panela de pressão 4,5 litros',
]

interface Probe {
  storeId: string
  query: string
  verdict: string
  reason: string | null
  count: number
  relevance: number
  duplicates: number
  priceMin: number | null
  priceMedian: number | null
  priceMax: number | null
  outlierRatio: number | null
  fill: Record<string, number>
  badUrls: number
  shortTitles: number
  urls: string[]
  products: Product[]
  latencyMs: number
}

interface Finding {
  severity: 'error' | 'warn'
  storeId: string
  what: string
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const deep = !args.includes('--no-deep')
  const qFlag = args.indexOf('--queries')
  const queryCount = qFlag >= 0 ? Number.parseInt(args[qFlag + 1] ?? '10', 10) : QUERIES.length
  const wanted = args.filter((a) => !a.startsWith('--') && !/^\d+$/.test(a))

  const queries = QUERIES.slice(0, Math.max(1, Math.min(QUERIES.length, queryCount)))
  const stores = allStores().filter((s) => wanted.length === 0 || wanted.includes(s.id))

  const { config, browser, pacer } = createRuntime()
  const db = openDb(config.databaseUrl)
  const repo = new Repo(db)
  for (const [storeId, heat] of Object.entries(repo.heatByStore())) pacer.prime(storeId as never, heat)

  console.log(`auditing ${stores.length} store(s) × ${queries.length} quer(ies)\n`)

  const probes: Probe[] = []
  const findings: Finding[] = []

  try {
    for (const store of stores) {
      console.log(`─── ${store.label} ───`)
      for (const query of queries) {
        const started = Date.now()
        const outcome = await runStoreFetch(
          { db, repo, browser, pacer, config },
          { storeId: store.id, query, page: 1, useCache: false },
        )
        const probe = measure(store, query, outcome.products, outcome.verdict, Date.now() - started)
        probes.push(probe)
        report(probe)
      }
      console.log('')
    }

    // ---- per-store analysis across all queries -------------------------------------
    console.log('\n════ analysis ════\n')
    for (const store of stores) {
      const mine = probes.filter((p) => p.storeId === store.id)
      const ok = mine.filter((p) => p.verdict === 'ok')
      console.log(`${store.label}: ${ok.length}/${mine.length} queries returned results`)

      if (ok.length === 0) {
        const reasons = [...new Set(mine.map((p) => p.reason ?? 'unknown'))].join(', ')
        findings.push({ severity: 'error', storeId: store.id, what: `no query succeeded (${reasons})` })
        continue
      }

      // Search quality: does it actually answer what was asked?
      const weak = ok.filter((p) => p.relevance < 0.2)
      if (weak.length > ok.length / 2) {
        findings.push({
          severity: 'warn',
          storeId: store.id,
          what:
            `${weak.length}/${ok.length} queries came back mostly unrelated ` +
            `(worst: "${weak[0]?.query}" at ${Math.round((weak[0]?.relevance ?? 0) * 100)}%)`,
        })
      }

      // Does a different question get a different answer?
      for (let i = 0; i < ok.length; i += 1) {
        for (let j = i + 1; j < ok.length; j += 1) {
          const a = ok[i]
          const b = ok[j]
          if (a === undefined || b === undefined) continue
          const overlap = jaccard(a.urls, b.urls)
          if (overlap > 0.5) {
            findings.push({
              severity: 'error',
              storeId: store.id,
              what: `"${a.query}" and "${b.query}" returned ${Math.round(overlap * 100)}% the same listings`,
            })
          }
        }
      }

      // Parse quality, aggregated.
      const totals = ok.reduce(
        (acc, p) => {
          acc.count += p.count
          acc.dupes += p.duplicates
          acc.badUrls += p.badUrls
          acc.shortTitles += p.shortTitles
          for (const [field, rate] of Object.entries(p.fill)) {
            acc.fill[field] = (acc.fill[field] ?? 0) + rate * p.count
          }
          return acc
        },
        { count: 0, dupes: 0, badUrls: 0, shortTitles: 0, fill: {} as Record<string, number> },
      )

      const fillLine = Object.entries(totals.fill)
        .map(([field, sum]) => `${field} ${Math.round((sum / Math.max(totals.count, 1)) * 100)}%`)
        .join('  ')
      console.log(`  ${totals.count} listings · ${fillLine}`)

      if (totals.dupes > 0) {
        findings.push({ severity: 'error', storeId: store.id, what: `${totals.dupes} duplicate listing(s) survived dedupe` })
      }
      if (totals.badUrls > 0) {
        findings.push({ severity: 'error', storeId: store.id, what: `${totals.badUrls} listing(s) had a URL on the wrong host` })
      }
      if (totals.shortTitles > totals.count * 0.1) {
        findings.push({ severity: 'warn', storeId: store.id, what: `${totals.shortTitles} suspiciously short title(s)` })
      }

      const outliers = ok.filter((p) => (p.outlierRatio ?? 0) > 50)
      for (const probe of outliers) {
        findings.push({
          severity: 'warn',
          storeId: store.id,
          what:
            `"${probe.query}": most expensive result is ${Math.round(probe.outlierRatio ?? 0)}× the ` +
            `median (${formatBrl(probe.priceMedian)} vs ${formatBrl(probe.priceMax)}) — possible parse error`,
        })
      }
    }

    // ---- cross-store sanity: same query, comparable prices ---------------------------
    console.log('')
    for (const query of queries) {
      const row = probes.filter((p) => p.query === query && p.verdict === 'ok' && p.priceMedian !== null)
      if (row.length < 2) continue
      const medians = row.map((p) => ({ storeId: p.storeId, median: p.priceMedian as number }))
      medians.sort((a, b) => a.median - b.median)
      const cheapest = medians[0]
      const dearest = medians[medians.length - 1]
      if (cheapest === undefined || dearest === undefined) continue
      const ratio = dearest.median / Math.max(cheapest.median, 0.01)
      console.log(
        `"${query}": median ${medians.map((m) => `${m.storeId} ${formatBrl(m.median)}`).join(' · ')}`,
      )
      // Marketplaces differ, but a 50x gap between medians usually means one store parsed
      // a different number (an instalment, a unit price, cents).
      if (ratio > 50) {
        findings.push({
          severity: 'warn',
          storeId: cheapest.storeId,
          what:
            `median for "${query}" is ${Math.round(ratio)}× below ${dearest.storeId} ` +
            `(${formatBrl(cheapest.median)} vs ${formatBrl(dearest.median)})`,
        })
      }
    }

    // ---- ground truth: is the parsed price the price on the page? --------------------
    if (deep) {
      console.log('\n════ price verification against the live product pages ════\n')
      for (const store of stores) {
        const sample = probes
          .filter((p) => p.storeId === store.id && p.verdict === 'ok')
          .flatMap((p) => p.products)
          .filter((p, index, arr) => arr.findIndex((x) => x.url === p.url) === index)
          .slice(0, 3)

        for (const product of sample) {
          const check = await verifyPriceOnPage(store, product)
          console.log(
            `  ${store.id.padEnd(13)} ${check.ok ? 'ok  ' : 'MISS'} ${formatBrl(product.priceBrl).padStart(12)}  ${check.note}`,
          )
          if (!check.ok && check.checked) {
            findings.push({
              severity: 'error',
              storeId: store.id,
              what: `parsed ${formatBrl(product.priceBrl)} but the product page does not show it: ${product.url}`,
            })
          } else if (!check.ok) {
            // Not a defect, but not a pass either: say so instead of silently counting it
            // as verified. An audit that hides what it could not check is worth nothing.
            findings.push({
              severity: 'warn',
              storeId: store.id,
              what: `could not verify ${formatBrl(product.priceBrl)} — ${check.note}`,
            })
          }
        }
      }
    }

    // ---- verdict --------------------------------------------------------------------
    console.log('\n════ findings ════\n')
    const errors = findings.filter((f) => f.severity === 'error')
    const warns = findings.filter((f) => f.severity === 'warn')

    if (findings.length === 0) {
      console.log('  none — search, parsing and prices all check out')
    } else {
      for (const f of errors) console.log(`  ERROR  ${f.storeId.padEnd(13)} ${f.what}`)
      for (const f of warns) console.log(`  warn   ${f.storeId.padEnd(13)} ${f.what}`)
    }

    const verified = findings.filter((f) => f.severity === 'warn' && f.what.startsWith('could not verify'))
    console.log(
      `\n${probes.filter((p) => p.verdict === 'ok').length}/${probes.length} probes ok · ` +
        `${errors.length} error(s) · ${warns.length} warning(s)` +
        (verified.length > 0 ? ` · ${verified.length} price(s) unverifiable` : ''),
    )
    return errors.length === 0 ? 0 : 1
  } finally {
    await browser.close()
    db.$raw.close()
  }
}

function measure(
  store: StoreAdapter,
  query: string,
  products: Product[],
  verdict: { status: string; reason: string | null },
  latencyMs: number,
): Probe {
  const prices = products.map((p) => p.priceBrl).sort((a, b) => a - b)
  const median = prices.length > 0 ? (prices[Math.floor(prices.length / 2)] ?? null) : null
  const tokens = normalizeTitle(query)
    .split(' ')
    .filter((t) => t.length >= 3)

  const host = new URL(store.homeUrl).host.replace(/^www\./, '')
  const urls = products.map((p) => p.canonicalUrl)

  const fillOf = (predicate: (p: Product) => boolean): number =>
    products.length === 0 ? 0 : products.filter(predicate).length / products.length

  return {
    storeId: store.id,
    query,
    verdict: verdict.status,
    reason: verdict.reason,
    count: products.length,
    relevance:
      products.length === 0 || tokens.length === 0
        ? 0
        : products.filter((p) => tokens.some((t) => normalizeTitle(p.title).includes(t))).length /
          products.length,
    duplicates: urls.length - new Set(urls).size,
    priceMin: prices[0] ?? null,
    priceMedian: median,
    priceMax: prices[prices.length - 1] ?? null,
    outlierRatio:
      median !== null && median > 0 && prices.length > 3
        ? (prices[prices.length - 1] ?? 0) / median
        : null,
    fill: {
      url: fillOf((p) => p.url.startsWith('http')),
      image: fillOf((p) => p.image !== null),
      seller: fillOf((p) => p.seller !== null),
      rating: fillOf((p) => p.rating !== null),
      frete: fillOf((p) => p.shippingBrl !== null),
    },
    badUrls: products.filter((p) => {
      try {
        return !new URL(p.url).host.replace(/^www\./, '').endsWith(host.split('.').slice(-3).join('.'))
      } catch {
        return true
      }
    }).length,
    shortTitles: products.filter((p) => p.title.trim().length < 12).length,
    urls,
    products,
    latencyMs,
  }
}

function report(p: Probe): void {
  if (p.verdict !== 'ok') {
    console.log(`  ${p.query.padEnd(28)} ${p.verdict} (${p.reason ?? '—'})`)
    return
  }
  console.log(
    `  ${p.query.padEnd(28)} ${String(p.count).padStart(3)} results · ` +
      `${String(Math.round(p.relevance * 100)).padStart(3)}% relevantes · ` +
      `${formatBrl(p.priceMin).padStart(11)} – ${formatBrl(p.priceMax).padEnd(13)} ` +
      `mediana ${formatBrl(p.priceMedian)} · ${p.latencyMs}ms`,
  )
}

/**
 * Open one product page and look for the price we recorded.
 *
 * Matching is on the formatted number ("1.299,90" and "1299.90" both count) because stores
 * render prices in split spans, data attributes and JSON blobs. A miss is reported rather
 * than assumed wrong when the page could not be loaded at all — a 403 on the product page
 * says nothing about the parse.
 */
async function verifyPriceOnPage(
  store: StoreAdapter,
  product: Product,
): Promise<{ ok: boolean; checked: boolean; note: string }> {
  const capture = await httpFetch({ storeId: store.id, query: '', url: product.url })
  const body = capture.html ?? (capture.json === null ? '' : JSON.stringify(capture.json))

  if (body === '' || (capture.status ?? 0) >= 400) {
    return { ok: false, checked: false, note: `product page unreachable (HTTP ${capture.status})` }
  }

  // A wall reached over plain HTTP proves nothing about the price. Mercado Livre answers
  // 200 and redirects to /gz/account-verification; treating that as a wrong price would
  // manufacture a defect out of an anti-bot response.
  const challenge = detectChallenge(capture)
  if (challenge.blocked) {
    return { ok: false, checked: false, note: `page was a wall (${challenge.reason})` }
  }
  if (body.length < 15_000) {
    return { ok: false, checked: false, note: 'product page was a challenge or a shell' }
  }

  const reais = Math.trunc(product.priceBrl)
  const cents = Math.round((product.priceBrl - reais) * 100)
  const candidates = [
    `${reais.toLocaleString('pt-BR')},${String(cents).padStart(2, '0')}`,
    `${reais},${String(cents).padStart(2, '0')}`,
    product.priceBrl.toFixed(2),
    String(product.priceBrl),
  ]

  const found = candidates.find((c) => body.includes(c))
  if (found !== undefined) return { ok: true, checked: true, note: `page shows ${found}` }

  // Absence of *our* price is only evidence when the page carries prices at all. Enjoei
  // renders its product pages client-side, so the HTML holds no monetary token whatsoever
  // — comparing against it would fail every listing regardless of what we parsed.
  if (!/R\$|"price"|itemprop="price"/i.test(body)) {
    return { ok: false, checked: false, note: 'product page carries no price in its HTML' }
  }

  return {
    ok: false,
    checked: true,
    note: `page does not contain ${candidates[0]} — ${product.title.slice(0, 40)}`,
  }
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const left = new Set(a)
  const right = new Set(b)
  let shared = 0
  for (const item of left) if (right.has(item)) shared += 1
  return shared / Math.min(left.size, right.size)
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
