import { formatBrl, type Product } from '@hub/schema'
import { allStores, getStore } from '@hub/stores'
import { groupProducts, totalLandedBrl } from '@hub/match'
import type { ToolDefinition } from '@hub/llm'

/**
 * Agent tools.
 *
 * Every tool returns structured data, never prose, and every argument is validated before
 * it reaches the database. The model cannot invent a shape that compiles, and it cannot
 * reach anything except through these functions.
 *
 * The database is a narrow port rather than an ORM handle: the worker backs it with
 * better-sqlite3 and the web app with Node's built-in sqlite. That keeps a native module
 * out of the bundled web server, and keeps this package testable with a plain object.
 */

export interface SqlPort {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[]
  one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined
  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number }
}

export interface ToolDeps {
  sql: SqlPort
  /** Runs a live search, injected by whoever owns the queue. */
  runSearch?: (args: { query: string; stores?: string[] }) => Promise<Product[]>
}

const NO_ARGS = { type: 'object', properties: {}, additionalProperties: false }

export function buildTools(deps: ToolDeps): ToolDefinition[] {
  return [
    listStoresTool(),
    searchStoresTool(deps),
    readResultsTool(deps),
    priceHistoryTool(deps),
    storeHealthTool(deps),
    createWatchTool(deps),
    raiseAlertTool(deps),
  ]
}

function listStoresTool(): ToolDefinition {
  return {
    name: 'list_stores',
    description:
      'List the marketplaces this system can search, with whether each needs a login and ' +
      'which transport it uses. Call this before deciding which stores to search.',
    inputSchema: NO_ARGS,
    run: () =>
      allStores().map((s) => ({
        id: s.id,
        label: s.label,
        session: s.session,
        transport: s.transport,
        notes: s.notes ?? null,
      })),
  }
}

function searchStoresTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'search_stores',
    description:
      'Run a live product search across one or more marketplaces and return the listings ' +
      'found, grouped where the same physical product appears at several stores. Prefer one ' +
      'well-chosen query over several near-identical ones: every store is deliberately paced.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search terms in Portuguese, as a shopper would type them',
        },
        stores: {
          type: 'array',
          items: { type: 'string', enum: allStores().map((s) => s.id) },
          description: 'Store ids to search. Omit to search all of them.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (input) => {
      const query = String(input['query'] ?? '').trim()
      if (query === '') return { error: 'query is required' }
      if (deps.runSearch === undefined) {
        return {
          error:
            'live search is not available here. Use read_results for listings already ' +
            'stored, and tell the user to run a search from the results pane.',
        }
      }
      const stores = Array.isArray(input['stores'])
        ? (input['stores'] as unknown[]).map(String).filter((id) => getStore(id) !== undefined)
        : undefined

      const found = await deps.runSearch({ query, stores })
      const groups = groupProducts(found)
      return {
        query,
        resultCount: found.length,
        groupCount: groups.length,
        groups: groups.slice(0, 25).map((g) => ({
          bestTotalBrl: g.bestTotalBrl,
          shippingUnknown: g.shippingUnknown,
          offers: g.products.slice(0, 5).map(offerView),
        })),
      }
    },
  }
}

function readResultsTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'read_results',
    description:
      'Search listings already stored from earlier searches, without touching any store. ' +
      'Use this before search_stores when recent results may already answer the question.',
    inputSchema: {
      type: 'object',
      properties: {
        contains: { type: 'string', description: 'Words to match against product titles' },
        maxPriceBrl: { type: 'number' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['contains'],
      additionalProperties: false,
    },
    run: (input) => {
      const contains = String(input['contains'] ?? '')
        .trim()
        .toLowerCase()
      if (contains === '') return { error: 'contains is required' }
      const limit = clampInt(input['limit'], 1, 100, 25)
      const maxPrice = typeof input['maxPriceBrl'] === 'number' ? input['maxPriceBrl'] : null

      const rows = deps.sql.all<{
        store_id: string
        title: string
        price_brl: number
        shipping_brl: number | null
        url: string
        seller: string | null
        condition: string
        verified_at: string | null
      }>(
        `SELECT store_id, title, price_brl, shipping_brl, url, seller, condition, verified_at
           FROM products
          WHERE normalized_title LIKE ?
            AND (? IS NULL OR price_brl <= ?)
          ORDER BY price_brl ASC
          LIMIT ?`,
        `%${contains}%`,
        maxPrice,
        maxPrice,
        limit,
      )

      return {
        count: rows.length,
        results: rows.map((r) => ({
          storeId: r.store_id,
          title: r.title,
          priceBrl: r.price_brl,
          priceLabel: formatBrl(r.price_brl),
          shippingBrl: r.shipping_brl,
          totalBrl: r.shipping_brl === null ? null : r.price_brl + r.shipping_brl,
          url: r.url,
          seller: r.seller,
          condition: r.condition,
          verifiedAt: r.verified_at,
        })),
      }
    },
  }
}

function priceHistoryTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'price_history',
    description:
      'Price observations recorded for one stored listing, newest first. Use it to say ' +
      'whether a discount is real or whether a raised price was simply restored.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Listing URL as returned by another tool' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['url'],
      additionalProperties: false,
    },
    run: (input) => {
      const url = String(input['url'] ?? '')
      const limit = clampInt(input['limit'], 1, 200, 50)

      const product = deps.sql.one<{ id: number; title: string }>(
        `SELECT id, title FROM products WHERE url = ? OR canonical_url = ? LIMIT 1`,
        url,
        url,
      )
      if (product === undefined) return { error: 'no stored listing with that URL' }

      const history = deps.sql.all<{
        price_brl: number
        shipping_brl: number | null
        observed_at: string
      }>(
        `SELECT price_brl, shipping_brl, observed_at FROM price_history
          WHERE product_id = ? ORDER BY observed_at DESC LIMIT ?`,
        product.id,
        limit,
      )

      const prices = history.map((h) => h.price_brl)
      return {
        title: product.title,
        observations: history.length,
        lowestBrl: prices.length > 0 ? Math.min(...prices) : null,
        highestBrl: prices.length > 0 ? Math.max(...prices) : null,
        history: history.map((h) => ({
          priceBrl: h.price_brl,
          shippingBrl: h.shipping_brl,
          observedAt: h.observed_at,
        })),
      }
    },
  }
}

function storeHealthTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'store_health',
    description:
      'Current state of each marketplace: whether it is returning results, why not, and ' +
      'what would fix it. Call this when results look thin, so you can say which stores were ' +
      'unavailable instead of implying the market is empty.',
    inputSchema: NO_ARGS,
    run: () =>
      deps.sql.all(
        `SELECT store_id AS storeId, verdict, reason, detail, result_count AS resultCount,
                heat, observed_at AS observedAt
           FROM store_health h
          WHERE h.id = (SELECT id FROM store_health WHERE store_id = h.store_id
                         ORDER BY observed_at DESC, id DESC LIMIT 1)
          ORDER BY store_id`,
      ),
  }
}

function createWatchTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'create_watch',
    description:
      'Watch a search on a schedule and alert when the total landed cost drops below a ' +
      'target. Confirm the query and the target with the user first: this creates recurring work.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        targetPriceBrl: { type: 'number', description: 'Alert below this total landed cost' },
        intervalMinutes: { type: 'integer', minimum: 60, maximum: 10_080 },
        stores: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: (input) => {
      const query = String(input['query'] ?? '').trim()
      if (query === '') return { error: 'query is required' }
      const result = deps.sql.run(
        `INSERT INTO watches (kind, query, target_price_brl, interval_minutes, stores, active)
         VALUES ('search', ?, ?, ?, ?, 1)`,
        query,
        typeof input['targetPriceBrl'] === 'number' ? input['targetPriceBrl'] : null,
        clampInt(input['intervalMinutes'], 60, 10_080, 720),
        Array.isArray(input['stores']) ? JSON.stringify(input['stores']) : null,
      )
      return { watchId: result.lastInsertRowid, query, created: true }
    },
  }
}

function raiseAlertTool(deps: ToolDeps): ToolDefinition {
  return {
    name: 'raise_alert',
    description:
      "Put a message in the user's in-app inbox. Use it for findings that matter when nobody " +
      'is watching the screen, such as a price drop or a store that broke.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['price_drop', 'restock', 'store_broken', 'store_recovered', 'medic_patch_ready'],
        },
        title: { type: 'string' },
        body: { type: 'string' },
        storeId: { type: 'string' },
      },
      required: ['type', 'title'],
      additionalProperties: false,
    },
    run: (input) => {
      deps.sql.run(
        `INSERT INTO alerts (type, title, body, store_id) VALUES (?, ?, ?, ?)`,
        String(input['type']),
        String(input['title']).slice(0, 200),
        input['body'] === undefined ? null : String(input['body']).slice(0, 2000),
        input['storeId'] === undefined ? null : String(input['storeId']),
      )
      return { raised: true }
    },
  }
}

function offerView(p: Product) {
  return {
    storeId: p.storeId,
    title: p.title,
    priceBrl: p.priceBrl,
    priceLabel: formatBrl(p.priceBrl),
    shippingBrl: p.shippingBrl,
    totalBrl: totalLandedBrl(p),
    condition: p.condition,
    seller: p.seller,
    url: p.url,
  }
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** Unread alert count, for the UI badge and the watchdog. */
export function unreadAlertCount(sql: SqlPort): number {
  return sql.one<{ n: number }>(`SELECT count(*) AS n FROM alerts WHERE read_at IS NULL`)?.n ?? 0
}
