/**
 * Schema DDL, applied idempotently.
 *
 * Hand-written rather than generated: one file, no codegen step, and it runs the same
 * way in a container as it does on a laptop. `packages/db/test/schema-parity.test.ts`
 * introspects the created database and fails if it drifts from the Drizzle table
 * definitions, so the duplication cannot rot silently.
 */
export const DDL: string[] = [
  `PRAGMA journal_mode = WAL`,
  `PRAGMA foreign_keys = ON`,
  `PRAGMA busy_timeout = 5000`,

  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    price_brl REAL NOT NULL,
    original_price_brl REAL,
    shipping_brl REAL,
    free_shipping INTEGER,
    image TEXT,
    seller TEXT,
    rating REAL,
    reviews_count INTEGER,
    in_stock INTEGER,
    condition TEXT NOT NULL DEFAULT 'unknown',
    model_code TEXT,
    normalized_title TEXT NOT NULL DEFAULT '',
    source_strategy TEXT NOT NULL,
    verified_at TEXT,
    first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS products_canonical_idx ON products (canonical_url)`,
  `CREATE INDEX IF NOT EXISTS products_store_idx ON products (store_id)`,
  `CREATE INDEX IF NOT EXISTS products_model_idx ON products (model_code)`,
  `CREATE INDEX IF NOT EXISTS products_price_idx ON products (price_brl)`,

  `CREATE TABLE IF NOT EXISTS price_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    price_brl REAL NOT NULL,
    shipping_brl REAL,
    in_stock INTEGER,
    verdict TEXT NOT NULL,
    observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS price_history_product_idx ON price_history (product_id, observed_at)`,

  `CREATE TABLE IF NOT EXISTS searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query TEXT NOT NULL,
    stores_requested TEXT NOT NULL,
    cep TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    result_count INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS searches_started_idx ON searches (started_at)`,

  `CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    lane TEXT NOT NULL DEFAULT 'http',
    store_id TEXT,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    priority INTEGER NOT NULL DEFAULT 0,
    lease_until TEXT,
    heartbeat_at TEXT,
    last_error TEXT,
    run_after TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    finished_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS jobs_claim_idx ON jobs (status, lane, run_after)`,
  `CREATE INDEX IF NOT EXISTS jobs_store_idx ON jobs (store_id, status)`,

  // Which listings a given search actually returned.
  //
  // Selecting products by "updated_at >= search.started_at" looked equivalent and was
  // wrong: a cache hit does not touch updated_at, so a repeated search rendered an empty
  // results pane while every store reported ok. Membership has to be recorded, not inferred.
  `CREATE TABLE IF NOT EXISTS search_results (
    search_id INTEGER NOT NULL REFERENCES searches(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    store_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (search_id, product_id)
  )`,
  `CREATE INDEX IF NOT EXISTS search_results_search_idx ON search_results (search_id)`,

  `CREATE TABLE IF NOT EXISTS store_health (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id TEXT NOT NULL,
    verdict TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    result_count INTEGER NOT NULL DEFAULT 0,
    null_rates TEXT,
    latency_ms INTEGER,
    transport TEXT,
    heat TEXT,
    escalated INTEGER NOT NULL DEFAULT 0,
    capture_path TEXT,
    observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS store_health_store_idx ON store_health (store_id, observed_at)`,

  // A hand-driven browser session: log in, or clear a CAPTCHA. Rows are the channel
  // between the UI ("open a window for me" / "I'm done") and whoever owns Chrome.
  `CREATE TABLE IF NOT EXISTS interactive_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'requested',
    message TEXT,
    outcome TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS interactive_sessions_open_idx ON interactive_sessions (status, created_at)`,

  `CREATE TABLE IF NOT EXISTS watches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT 'search',
    query TEXT,
    product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
    stores TEXT,
    target_price_brl REAL,
    interval_minutes INTEGER NOT NULL DEFAULT 720,
    last_run_at TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS watches_active_idx ON watches (active, last_run_at)`,

  `CREATE TABLE IF NOT EXISTS parsers (
    store_id TEXT PRIMARY KEY,
    strategy TEXT NOT NULL,
    fixture_name TEXT,
    fixture_hash TEXT,
    last_ok_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,

  `CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    store_id TEXT,
    product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    body TEXT,
    payload TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS alerts_unread_idx ON alerts (read_at, created_at)`,

  `CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    left_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    right_product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    same INTEGER NOT NULL,
    basis TEXT NOT NULL,
    confidence REAL,
    reason TEXT,
    decided_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS matches_pair_idx ON matches (left_product_id, right_product_id)`,

  `CREATE TABLE IF NOT EXISTS result_cache (
    key TEXT PRIMARY KEY,
    store_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `CREATE INDEX IF NOT EXISTS result_cache_expiry_idx ON result_cache (expires_at)`,
]
