import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/**
 * SQLite is both the database and the job queue. One file, no broker, and a queue
 * that survives a restart — which is what makes a slow multi-store scrape a durable
 * job rather than a hung HTTP request.
 */

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`

/** One row per listing per store, refreshed as it is re-seen. */
export const products = sqliteTable(
  'products',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    storeId: text('store_id').notNull(),
    canonicalUrl: text('canonical_url').notNull(),
    url: text('url').notNull(),
    title: text('title').notNull(),
    priceBrl: real('price_brl').notNull(),
    originalPriceBrl: real('original_price_brl'),
    shippingBrl: real('shipping_brl'),
    freeShipping: integer('free_shipping', { mode: 'boolean' }),
    image: text('image'),
    seller: text('seller'),
    rating: real('rating'),
    reviewsCount: integer('reviews_count'),
    inStock: integer('in_stock', { mode: 'boolean' }),
    condition: text('condition').notNull().default('unknown'),
    modelCode: text('model_code'),
    normalizedTitle: text('normalized_title').notNull().default(''),
    sourceStrategy: text('source_strategy').notNull(),
    /** Last time a live fetch confirmed this price. */
    verifiedAt: text('verified_at'),
    firstSeenAt: text('first_seen_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => ({
    byCanonical: uniqueIndex('products_canonical_idx').on(t.canonicalUrl),
    byStore: index('products_store_idx').on(t.storeId),
    byModel: index('products_model_idx').on(t.modelCode),
    byPrice: index('products_price_idx').on(t.priceBrl),
  }),
)

/** Append-only. Never updated, so a price history cannot be rewritten. */
export const priceHistory = sqliteTable(
  'price_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    priceBrl: real('price_brl').notNull(),
    shippingBrl: real('shipping_brl'),
    inStock: integer('in_stock', { mode: 'boolean' }),
    verdict: text('verdict').notNull(),
    observedAt: text('observed_at').notNull().default(now),
  },
  (t) => ({
    byProduct: index('price_history_product_idx').on(t.productId, t.observedAt),
  }),
)

export const searches = sqliteTable(
  'searches',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    query: text('query').notNull(),
    storesRequested: text('stores_requested', { mode: 'json' }).notNull(),
    cep: text('cep'),
    status: text('status').notNull().default('running'),
    resultCount: integer('result_count').notNull().default(0),
    startedAt: text('started_at').notNull().default(now),
    finishedAt: text('finished_at'),
  },
  (t) => ({ byStarted: index('searches_started_idx').on(t.startedAt) }),
)

/**
 * The queue. A claim is a lease with a heartbeat, so a worker that dies mid-job
 * releases it instead of stranding it.
 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type').notNull(),
    /** 'http' jobs run in a small pool; 'browser' jobs are serialised to one. */
    lane: text('lane').notNull().default('http'),
    storeId: text('store_id'),
    payload: text('payload', { mode: 'json' }).notNull(),
    status: text('status').notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    priority: integer('priority').notNull().default(0),
    leaseUntil: text('lease_until'),
    heartbeatAt: text('heartbeat_at'),
    lastError: text('last_error'),
    /** Jobs for the same store are grouped so a search visits each profile once. */
    runAfter: text('run_after').notNull().default(now),
    createdAt: text('created_at').notNull().default(now),
    finishedAt: text('finished_at'),
  },
  (t) => ({
    byClaim: index('jobs_claim_idx').on(t.status, t.lane, t.runAfter),
    byStore: index('jobs_store_idx').on(t.storeId, t.status),
  }),
)

/**
 * Which listings a search returned. Recorded rather than inferred from timestamps: a
 * cache hit leaves updated_at alone, so a time-window query silently returned nothing.
 */
export const searchResults = sqliteTable(
  'search_results',
  {
    searchId: integer('search_id')
      .notNull()
      .references(() => searches.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    storeId: text('store_id').notNull(),
    position: integer('position').notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.searchId, t.productId] }),
    bySearch: index('search_results_search_idx').on(t.searchId),
  }),
)

/** One row per fetch. The health strip and drift monitor both read from here. */
export const storeHealth = sqliteTable(
  'store_health',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    storeId: text('store_id').notNull(),
    verdict: text('verdict').notNull(),
    reason: text('reason'),
    detail: text('detail'),
    resultCount: integer('result_count').notNull().default(0),
    nullRates: text('null_rates', { mode: 'json' }),
    latencyMs: integer('latency_ms'),
    transport: text('transport'),
    heat: text('heat'),
    escalated: integer('escalated', { mode: 'boolean' }).notNull().default(false),
    /** Where the raw capture was kept, for the repair agent. */
    capturePath: text('capture_path'),
    observedAt: text('observed_at').notNull().default(now),
  },
  (t) => ({
    byStore: index('store_health_store_idx').on(t.storeId, t.observedAt),
  }),
)

/**
 * A browser window opened for the user to drive by hand.
 *
 * status: requested -> opening -> waiting -> finishing -> done | failed | expired
 *
 * The row is how the web app asks the worker (which owns Chrome) to open a window, and
 * how the user says "I'm finished" without needing a terminal.
 */
export const interactiveSessions = sqliteTable(
  'interactive_sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    storeId: text('store_id').notNull(),
    /** 'login' seeds a session; 'unblock' clears a CAPTCHA or bot wall. */
    mode: text('mode').notNull(),
    status: text('status').notNull().default('requested'),
    message: text('message'),
    outcome: text('outcome'),
    createdAt: text('created_at').notNull().default(now),
    updatedAt: text('updated_at').notNull().default(now),
  },
  (t) => ({ byOpen: index('interactive_sessions_open_idx').on(t.status, t.createdAt) }),
)

export const watches = sqliteTable(
  'watches',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind').notNull().default('search'),
    query: text('query'),
    productId: integer('product_id').references(() => products.id, { onDelete: 'cascade' }),
    stores: text('stores', { mode: 'json' }),
    targetPriceBrl: real('target_price_brl'),
    /** Cron-ish interval in minutes. */
    intervalMinutes: integer('interval_minutes').notNull().default(720),
    lastRunAt: text('last_run_at'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => ({ byActive: index('watches_active_idx').on(t.active, t.lastRunAt) }),
)

/** Which adapter version and fixture a store's last good read came from. */
export const parsers = sqliteTable('parsers', {
  storeId: text('store_id').primaryKey(),
  strategy: text('strategy').notNull(),
  fixtureName: text('fixture_name'),
  fixtureHash: text('fixture_hash'),
  lastOkAt: text('last_ok_at'),
  updatedAt: text('updated_at').notNull().default(now),
})

export const alerts = sqliteTable(
  'alerts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type').notNull(),
    storeId: text('store_id'),
    productId: integer('product_id').references(() => products.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    body: text('body'),
    payload: text('payload', { mode: 'json' }),
    readAt: text('read_at'),
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => ({ byUnread: index('alerts_unread_idx').on(t.readAt, t.createdAt) }),
)

/** Cached cross-store match decisions, so the same pair is never re-judged. */
export const matches = sqliteTable(
  'matches',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    leftProductId: integer('left_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    rightProductId: integer('right_product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    same: integer('same', { mode: 'boolean' }).notNull(),
    /** 'model_code' | 'canonical_url' | 'title' | 'agent' */
    basis: text('basis').notNull(),
    confidence: real('confidence'),
    reason: text('reason'),
    decidedAt: text('decided_at').notNull().default(now),
  },
  (t) => ({
    byPair: uniqueIndex('matches_pair_idx').on(t.leftProductId, t.rightProductId),
  }),
)

/** Cached search result sets: cache the tail, verify the head. */
export const resultCache = sqliteTable(
  'result_cache',
  {
    key: text('key').primaryKey(),
    storeId: text('store_id').notNull(),
    payload: text('payload', { mode: 'json' }).notNull(),
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull().default(now),
  },
  (t) => ({ byExpiry: index('result_cache_expiry_idx').on(t.expiresAt) }),
)
