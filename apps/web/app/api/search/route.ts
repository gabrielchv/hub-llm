import { NextResponse } from 'next/server'
import { allStores, resolveStores } from '@hub/stores'
import { searchSpecSchema } from '@hub/schema'
import { config, isoNow, run } from '../../../lib/store'

/**
 * Start a search: one job per store, drained by the worker.
 *
 * Returns immediately with a search id; progress arrives over SSE. A twelve-store search
 * is a job the user watches, not a request that hangs.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const parsed = searchSpecSchema.safeParse(await request.json().catch(() => null))

  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid search', issues: parsed.error.issues.map((i) => i.message) },
      { status: 400 },
    )
  }

  const spec = parsed.data
  const { stores, unknown } = resolveStores(spec.stores)
  if (stores.length === 0) {
    return NextResponse.json(
      { error: 'no known stores requested', unknown, known: allStores().map((s) => s.id) },
      { status: 400 },
    )
  }

  const cfg = config()
  const inserted = run(
    `INSERT INTO searches (query, stores_requested, cep, status, started_at)
     VALUES (?, ?, ?, 'running', ?)`,
    spec.query,
    JSON.stringify(stores.map((s) => s.id)),
    spec.cep ?? cfg.cep,
    isoNow(),
  )
  const searchId = inserted.lastInsertRowid

  for (const store of stores) {
    for (let page = 1; page <= spec.pages; page += 1) {
      run(
        `INSERT INTO jobs (type, lane, store_id, payload, status, priority, run_after, created_at)
         VALUES ('search.store', ?, ?, ?, 'queued', ?, ?, ?)`,
        store.transport[0] === 'http' ? 'http' : 'browser',
        store.id,
        JSON.stringify({
          type: 'search.store',
          searchId,
          storeId: store.id,
          query: spec.query,
          page,
        }),
        page,
        isoNow(),
        isoNow(),
      )
    }
  }

  return NextResponse.json({
    searchId,
    query: spec.query,
    stores: stores.map((s) => ({ id: s.id, label: s.label, transport: s.transport[0] })),
    unknownStores: unknown,
    jobCount: stores.length * spec.pages,
  })
}
