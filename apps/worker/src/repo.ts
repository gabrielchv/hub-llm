import { and, desc, eq, gte, sql } from 'drizzle-orm'
import {
  alerts,
  isoNow,
  priceHistory,
  products as productsTable,
  resultCache,
  storeHealth,
  type Db,
} from '@hub/db'
import { normalizeTitle, type Heat, type Product, type Verdict } from '@hub/schema'

/**
 * Everything that writes to the database lives here, so persistence rules are in one
 * place: prices append to history rather than overwrite it, and a store's health is a
 * time series rather than a boolean.
 */

export interface UpsertResult {
  productId: number
  priceChanged: boolean
  previousPriceBrl: number | null
  isNew: boolean
}

export class Repo {
  constructor(private readonly db: Db) {}

  /**
   * Insert or refresh a listing, keyed on canonical URL, and append to price history
   * whenever the price moved.
   *
   * History is append-only on purpose: a price we recorded is a fact about a moment,
   * and rewriting it would make the sparkline in the UI a lie.
   */
  upsertProduct(product: Product, verdict: Verdict['status']): UpsertResult {
    return this.db.transaction((tx) => {
      const existing = tx
        .select({ id: productsTable.id, priceBrl: productsTable.priceBrl })
        .from(productsTable)
        .where(eq(productsTable.canonicalUrl, product.canonicalUrl))
        .limit(1)
        .all()[0]

      const row = {
        storeId: product.storeId,
        canonicalUrl: product.canonicalUrl,
        url: product.url,
        title: product.title,
        priceBrl: product.priceBrl,
        originalPriceBrl: product.originalPriceBrl,
        shippingBrl: product.shippingBrl,
        freeShipping: product.freeShipping,
        image: product.image,
        seller: product.seller,
        rating: product.rating,
        reviewsCount: product.reviewsCount,
        inStock: product.inStock,
        condition: product.condition,
        modelCode: product.modelCode,
        normalizedTitle: normalizeTitle(product.title),
        sourceStrategy: product.sourceStrategy,
        verifiedAt: product.capturedAt,
        updatedAt: isoNow(),
      }

      let productId: number
      let priceChanged: boolean
      let previousPriceBrl: number | null = null

      if (existing === undefined) {
        const inserted = tx
          .insert(productsTable)
          .values(row)
          .returning({ id: productsTable.id })
          .all()
        productId = inserted[0]?.id ?? -1
        priceChanged = true
      } else {
        productId = existing.id
        previousPriceBrl = existing.priceBrl
        priceChanged = existing.priceBrl !== product.priceBrl
        tx.update(productsTable).set(row).where(eq(productsTable.id, productId)).run()
      }

      if (priceChanged) {
        tx.insert(priceHistory)
          .values({
            productId,
            priceBrl: product.priceBrl,
            shippingBrl: product.shippingBrl,
            inStock: product.inStock,
            verdict,
          })
          .run()
      }

      return { productId, priceChanged, previousPriceBrl, isNew: existing === undefined }
    })
  }

  upsertMany(items: Product[], verdict: Verdict['status']): UpsertResult[] {
    return items.map((p) => this.upsertProduct(p, verdict))
  }

  /** Record which listings a search returned, so results never depend on timestamps. */
  linkSearchResults(searchId: number, storeId: string, productIds: number[]): void {
    if (productIds.length === 0) return
    const stmt = this.db.$raw.prepare(
      `INSERT OR IGNORE INTO search_results (search_id, product_id, store_id, position)
       VALUES (?, ?, ?, ?)`,
    )
    this.db.$raw.transaction(() => {
      productIds.forEach((productId, index) => stmt.run(searchId, productId, storeId, index))
    })()
  }

  /** Ids for listings already stored, used when a fetch was served from cache. */
  idsForCanonicalUrls(urls: string[]): number[] {
    if (urls.length === 0) return []
    const placeholders = urls.map(() => '?').join(',')
    const rows = this.db.$raw
      .prepare(`SELECT id FROM products WHERE canonical_url IN (${placeholders})`)
      .all(...urls) as Array<{ id: number }>
    return rows.map((r) => r.id)
  }

  /** One row per fetch: this is what the health strip and the drift monitor read. */
  recordHealth(args: {
    storeId: string
    verdict: Verdict
    latencyMs: number
    transport: string
    heat: Heat
    escalated: boolean
    capturePath?: string | null
  }): void {
    this.db
      .insert(storeHealth)
      .values({
        storeId: args.storeId,
        verdict: args.verdict.status,
        reason: args.verdict.reason,
        detail: args.verdict.detail,
        resultCount: args.verdict.resultCount,
        nullRates: args.verdict.nullRates as unknown as string,
        latencyMs: args.latencyMs,
        transport: args.transport,
        heat: args.heat,
        escalated: args.escalated,
        capturePath: args.capturePath ?? null,
      })
      .run()
  }

  /** Latest health row per store, for the UI strip. */
  latestHealth(): Array<{
    storeId: string
    verdict: string
    reason: string | null
    detail: string | null
    resultCount: number
    heat: string | null
    observedAt: string
  }> {
    return this.db.$raw
      .prepare(
        `SELECT store_id AS storeId, verdict, reason, detail, result_count AS resultCount,
                heat, observed_at AS observedAt
           FROM store_health h
          WHERE h.id = (SELECT id FROM store_health
                         WHERE store_id = h.store_id
                         ORDER BY observed_at DESC, id DESC LIMIT 1)
          ORDER BY store_id`,
      )
      .all() as ReturnType<Repo['latestHealth']>
  }

  /**
   * Rolling window used by the drift monitor: sustained degradation over the last N
   * fetches, so one flaky request never trips an alert.
   */
  recentHealth(storeId: string, limit = 20): Array<{ verdict: string; resultCount: number }> {
    return this.db
      .select({ verdict: storeHealth.verdict, resultCount: storeHealth.resultCount })
      .from(storeHealth)
      .where(eq(storeHealth.storeId, storeId))
      .orderBy(desc(storeHealth.observedAt), desc(storeHealth.id))
      .limit(limit)
      .all()
  }

  /** Current heat per store, so a restart does not forget that a store is hot. */
  heatByStore(): Record<string, Heat> {
    const rows = this.latestHealth()
    const out: Record<string, Heat> = {}
    for (const row of rows) {
      if (row.heat === 'cool' || row.heat === 'warm' || row.heat === 'hot') out[row.storeId] = row.heat
    }
    return out
  }

  raiseAlert(args: {
    type: string
    title: string
    body?: string
    storeId?: string | null
    productId?: number | null
    payload?: unknown
  }): void {
    this.db
      .insert(alerts)
      .values({
        type: args.type,
        title: args.title,
        body: args.body ?? null,
        storeId: args.storeId ?? null,
        productId: args.productId ?? null,
        payload: (args.payload ?? null) as unknown as string,
      })
      .run()
  }

  /** Deduplicate alerts: one open alert per store and type, not one per fetch. */
  hasRecentAlert(type: string, storeId: string, withinMs = 6 * 60 * 60 * 1000): boolean {
    const since = isoNow(-withinMs)
    const row = this.db
      .select({ count: sql<number>`count(*)`.as('count') })
      .from(alerts)
      .where(and(eq(alerts.type, type), eq(alerts.storeId, storeId), gte(alerts.createdAt, since)))
      .all()[0]
    return (row?.count ?? 0) > 0
  }

  cacheGet(key: string): Product[] | null {
    const row = this.db
      .select({ payload: resultCache.payload, expiresAt: resultCache.expiresAt })
      .from(resultCache)
      .where(eq(resultCache.key, key))
      .limit(1)
      .all()[0]
    if (row === undefined) return null
    if (row.expiresAt < isoNow()) return null
    return row.payload as unknown as Product[]
  }

  cachePut(key: string, storeId: string, payload: Product[], ttlMs: number): void {
    this.db.$raw
      .prepare(
        `INSERT INTO result_cache (key, store_id, payload, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`,
      )
      .run(key, storeId, JSON.stringify(payload), isoNow(ttlMs))
  }

  /** Drop expired cache rows. Cheap, and keeps the file from growing without bound. */
  pruneCache(): number {
    const info = this.db.$raw.prepare(`DELETE FROM result_cache WHERE expires_at < ?`).run(isoNow())
    return info.changes
  }
}
