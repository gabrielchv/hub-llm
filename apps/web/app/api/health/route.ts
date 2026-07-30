import { NextResponse } from 'next/server'
import { allStores, pendingStoreIds } from '@hub/stores'
import { all } from '../../../lib/store'

/**
 * The store-health strip.
 *
 * Every store has a state and, when it is not ok, a typed reason plus the one action that
 * fixes it. Stores with no adapter are listed as such rather than hidden: a gap the user
 * knows about is very different from a store that silently returns nothing.
 */

const ACTIONS: Record<string, string> = {
  no_session: 'run pnpm seed:login for this store',
  session_expired: 'reseed the login for this store',
  challenge: 'the store is challenging us; pacing has already backed off',
  blocked: 'the store is blocking us; pacing has already backed off',
  layout_changed: 'review the repair patch for this adapter',
  irrelevant_results: 'the search URL may have changed; review the adapter',
  parse_error: 'review the repair patch for this adapter',
  timeout: 'retry; the store or the connection was slow',
  http_error: 'retry; the store returned an error',
  not_implemented: 'no adapter written for this store yet',
}

interface HealthRow {
  storeId: string
  verdict: string
  reason: string | null
  detail: string | null
  resultCount: number
  transport: string | null
  heat: string | null
  latencyMs: number | null
  observedAt: string
}

export async function GET(): Promise<NextResponse> {
  const latest = all<HealthRow>(
    `SELECT store_id AS storeId, verdict, reason, detail, result_count AS resultCount,
            transport, heat, latency_ms AS latencyMs, observed_at AS observedAt
       FROM store_health h
      WHERE h.id = (SELECT id FROM store_health WHERE store_id = h.store_id
                     ORDER BY observed_at DESC, id DESC LIMIT 1)`,
  )
  const byStore = new Map(latest.map((row) => [row.storeId, row]))

  const stores = allStores().map((store) => {
    const row = byStore.get(store.id)
    return {
      id: store.id,
      label: store.label,
      session: store.session,
      transport: store.transport[0] ?? 'http',
      // Never verified is its own state: not healthy, not broken.
      verdict: row?.verdict ?? 'unknown',
      reason: row?.reason ?? null,
      detail: row?.detail ?? null,
      action: row?.reason ? (ACTIONS[row.reason] ?? null) : null,
      resultCount: row?.resultCount ?? 0,
      heat: row?.heat ?? 'cool',
      latencyMs: row?.latencyMs ?? null,
      observedAt: row?.observedAt ?? null,
    }
  })

  const pending = pendingStoreIds().map((id) => ({
    id,
    label: id,
    session: 'unknown',
    transport: 'none',
    verdict: 'broken',
    reason: 'not_implemented',
    detail: 'no adapter written for this store yet',
    action: ACTIONS['not_implemented'] ?? null,
    resultCount: 0,
    heat: 'cool',
    latencyMs: null,
    observedAt: null,
  }))

  return NextResponse.json({ stores: [...stores, ...pending] })
}
