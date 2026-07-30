import 'server-only'
import { allStores, resolveStores } from '@hub/stores'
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

  return loadProducts(chosen.map((s) => s.id), startedAt)
}

function loadProducts(stores: string[], since: string): Product[] {
  if (stores.length === 0) return []
  const placeholders = stores.map(() => '?').join(',')
  const rows = all<Record<string, unknown>>(
    `SELECT store_id, title, price_brl, original_price_brl, shipping_brl, free_shipping, url,
            canonical_url, image, seller, rating, reviews_count, in_stock, condition,
            model_code, source_strategy, verified_at, updated_at
       FROM products
      WHERE store_id IN (${placeholders}) AND updated_at >= ?
      ORDER BY price_brl ASC
      LIMIT 300`,
    ...stores,
    since,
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
