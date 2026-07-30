import { filterByQuery, groupProducts, type ProductGroup } from '@hub/match'
import { productSchema, type Product } from '@hub/schema'
import { all, one } from '../../../../../lib/store'

/**
 * Server-sent events for one search.
 *
 * Each store is reported the moment its job settles rather than everything arriving at
 * the end, which is what makes a slow browser store not hold up the fast HTTP ones.
 *
 * The stream polls the database because the worker is a separate process: the jobs table
 * is the channel between them, and polling a local SQLite file costs nothing.
 */

const POLL_MS = 600
const MAX_DURATION_MS = 5 * 60 * 1000

interface JobRow {
  status: string
  store_id: string | null
  payload: string
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params
  const searchId = Number.parseInt(id, 10)
  if (!Number.isFinite(searchId)) return new Response('bad search id', { status: 400 })

  const search = one<{ query: string; stores_requested: string; started_at: string }>(
    `SELECT query, stores_requested, started_at FROM searches WHERE id = ?`,
    searchId,
  )
  if (search === undefined) return new Response('no such search', { status: 404 })

  const requestedStores = safeJsonArray(search.stores_requested)
  const startedAt = search.started_at // used only to scope the per-store health lookup

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder()
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }

      const reported = new Set<string>()
      const deadline = Date.now() + MAX_DURATION_MS
      let finished = false

      send('start', { searchId, query: search.query, stores: requestedStores })

      while (!finished && Date.now() < deadline) {
        const jobs = all<JobRow>(
          `SELECT status, store_id, payload FROM jobs
            WHERE type = 'search.store' AND json_extract(payload, '$.searchId') = ?`,
          searchId,
        )
        const settled = jobs.filter((j) => j.status === 'done' || j.status === 'failed')

        for (const job of settled) {
          const storeId = job.store_id ?? 'unknown'
          if (reported.has(storeId)) continue
          reported.add(storeId)

          const health = one<{
            verdict: string
            reason: string | null
            detail: string | null
            result_count: number
            transport: string | null
            latency_ms: number | null
          }>(
            `SELECT verdict, reason, detail, result_count, transport, latency_ms
               FROM store_health
              WHERE store_id = ? AND observed_at >= ?
              ORDER BY observed_at DESC, id DESC LIMIT 1`,
            storeId,
            startedAt,
          )

          send('store', {
            storeId,
            status: job.status,
            verdict: health?.verdict ?? 'unknown',
            reason: health?.reason ?? null,
            detail: health?.detail ?? null,
            resultCount: health?.result_count ?? 0,
            transport: health?.transport ?? null,
            latencyMs: health?.latency_ms ?? null,
          })
        }

        send('progress', {
          total: jobs.length,
          settled: settled.length,
          done: jobs.filter((j) => j.status === 'done').length,
          failed: jobs.filter((j) => j.status === 'failed').length,
        })

        if (jobs.length > 0 && settled.length === jobs.length) {
          const loaded = loadGroups(searchId, search.query)
          send('results', { groups: serialize(loaded.groups), hiddenIrrelevant: loaded.hidden })
          send('end', { searchId })
          finished = true
          break
        }

        await sleep(POLL_MS)
      }

      if (!finished) {
        const loaded = loadGroups(searchId, search.query)
        send('results', { groups: serialize(loaded.groups), hiddenIrrelevant: loaded.hidden })
        send('end', { searchId, timedOut: true })
      }
      controller.close()
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  })
}

/**
 * Listings this search returned, by recorded membership.
 *
 * Not "products updated since the search started": that looked equivalent and broke on a
 * cache hit, which does not touch updated_at — every store reported ok and the pane was
 * empty. Membership is written by the worker as each store settles.
 */
function loadGroups(searchId: number, query: string): { groups: ProductGroup[]; hidden: number } {
  const rows = all<Record<string, unknown>>(
    `SELECT p.store_id, p.title, p.price_brl, p.original_price_brl, p.shipping_brl,
            p.free_shipping, p.url, p.canonical_url, p.image, p.seller, p.rating,
            p.reviews_count, p.in_stock, p.condition, p.model_code, p.source_strategy,
            p.verified_at, p.updated_at
       FROM search_results sr
       JOIN products p ON p.id = sr.product_id
      WHERE sr.search_id = ?
      ORDER BY p.price_brl ASC
      LIMIT 400`,
    searchId,
  )

  const products: Product[] = []
  for (const row of rows) {
    const parsed = productSchema.safeParse({
      storeId: row['store_id'],
      title: row['title'],
      priceBrl: row['price_brl'],
      originalPriceBrl: row['original_price_brl'],
      shippingBrl: row['shipping_brl'],
      freeShipping: toBool(row['free_shipping']),
      url: row['url'],
      canonicalUrl: row['canonical_url'],
      image: row['image'],
      seller: row['seller'],
      rating: row['rating'],
      reviewsCount: row['reviews_count'],
      inStock: toBool(row['in_stock']),
      condition: row['condition'],
      modelCode: row['model_code'],
      sourceStrategy: row['source_strategy'],
      capturedAt: (row['verified_at'] ?? row['updated_at']) as string,
    })
    if (parsed.success) products.push(parsed.data)
  }

  // Hide listings that answer a different question; they stay in the database.
  const { kept, hidden } = filterByQuery(products, query)
  return { groups: groupProducts(kept), hidden }
}

function serialize(groups: ProductGroup[]) {
  return groups.slice(0, 120).map((g) => ({
    key: g.key,
    basis: g.basis,
    bestTotalBrl: g.bestTotalBrl,
    shippingUnknown: g.shippingUnknown,
    offers: g.products.map((p) => ({
      storeId: p.storeId,
      title: p.title,
      priceBrl: p.priceBrl,
      originalPriceBrl: p.originalPriceBrl,
      shippingBrl: p.shippingBrl,
      freeShipping: p.freeShipping,
      totalBrl: p.shippingBrl === null ? null : p.priceBrl + p.shippingBrl,
      url: p.url,
      image: p.image,
      seller: p.seller,
      rating: p.rating,
      reviewsCount: p.reviewsCount,
      condition: p.condition,
      sourceStrategy: p.sourceStrategy,
      capturedAt: p.capturedAt,
    })),
  }))
}

/** SQLite has no boolean type; 0/1 come back as numbers. */
function toBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  return Number(value) !== 0
}

function safeJsonArray(text: string): string[] {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
