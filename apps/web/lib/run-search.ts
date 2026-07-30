import 'server-only'
import { allStores, resolveStores } from '@hub/stores'
import { filterByQuery } from '@hub/match'
import { productSchema, type Product } from '@hub/schema'
import { all, isoNow, one, run } from './store'

/**
 * Enqueue a live search and wait for the worker to finish it.
 *
 * This is what lets the chat agent actually search rather than only read what is already
 * stored. It waits on the jobs table — the same channel the SSE stream watches — and gives
 * up after a bounded time so one slow store cannot hold a chat turn open indefinitely.
 * A timeout returns whatever did arrive, which is the honest answer: partial results with
 * the store-health strip explaining the rest.
 */

const POLL_MS = 700
const DEFAULT_TIMEOUT_MS = 100_000

export async function runSearchAndWait(args: {
  query: string
  stores?: string[]
  timeoutMs?: number
}): Promise<Product[]> {
  const { stores } = resolveStores(args.stores)
  const chosen = stores.length > 0 ? stores : allStores()
  const startedAt = isoNow()

  const inserted = run(
    `INSERT INTO searches (query, stores_requested, status, started_at)
     VALUES (?, ?, 'running', ?)`,
    args.query,
    JSON.stringify(chosen.map((s) => s.id)),
    startedAt,
  )
  const searchId = inserted.lastInsertRowid

  for (const store of chosen) {
    run(
      `INSERT INTO jobs (type, lane, store_id, payload, status, priority, run_after, created_at)
       VALUES ('search.store', ?, ?, ?, 'queued', 0, ?, ?)`,
      store.transport[0] === 'http' ? 'http' : 'browser',
      store.id,
      JSON.stringify({
        type: 'search.store',
        searchId,
        storeId: store.id,
        query: args.query,
        page: 1,
      }),
      isoNow(),
      isoNow(),
    )
  }

  const deadline = Date.now() + (args.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  while (Date.now() < deadline) {
    const counts = one<{ total: number; settled: number }>(
      `SELECT count(*) AS total,
              sum(CASE WHEN status IN ('done','failed') THEN 1 ELSE 0 END) AS settled
         FROM jobs
        WHERE type = 'search.store' AND json_extract(payload, '$.searchId') = ?`,
      searchId,
    )
    if (counts !== undefined && counts.total > 0 && counts.settled >= counts.total) break
    await sleep(POLL_MS)
  }

  run(
    `UPDATE searches SET status = 'done', finished_at = ? WHERE id = ?`,
    isoNow(),
    searchId,
  )

  // Same rule as the results pane: the agent should not reason about a gift card when the
  // user asked for trainers.
  return filterByQuery(loadProducts(searchId), args.query).kept
}

/** Listings this search returned, by recorded membership rather than by timestamp. */
function loadProducts(searchId: number): Product[] {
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
  return products
}

function toBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  return Number(value) !== 0
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
