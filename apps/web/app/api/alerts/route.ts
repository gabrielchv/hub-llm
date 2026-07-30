import { NextResponse } from 'next/server'
import { all, isoNow, one, run } from '../../../lib/store'

/** The in-app inbox: price drops, restocks, red stores, repair patches awaiting review. */
export async function GET(): Promise<NextResponse> {
  const rows = all<{
    id: number
    type: string
    store_id: string | null
    title: string
    body: string | null
    read_at: string | null
    created_at: string
  }>(
    `SELECT id, type, store_id, title, body, read_at, created_at
       FROM alerts ORDER BY created_at DESC, id DESC LIMIT 50`,
  )
  const unread = one<{ n: number }>(`SELECT count(*) AS n FROM alerts WHERE read_at IS NULL`)

  return NextResponse.json({
    unread: unread?.n ?? 0,
    alerts: rows.map((row) => ({
      id: row.id,
      type: row.type,
      storeId: row.store_id,
      title: row.title,
      body: row.body,
      read: row.read_at !== null,
      createdAt: row.created_at,
    })),
  })
}

/** Mark one alert, or all of them, as read. */
export async function POST(request: Request): Promise<NextResponse> {
  const body = (await request.json().catch(() => ({}))) as { id?: number; all?: boolean }

  if (body.all === true) {
    run(`UPDATE alerts SET read_at = ? WHERE read_at IS NULL`, isoNow())
    return NextResponse.json({ ok: true, scope: 'all' })
  }
  if (typeof body.id !== 'number') {
    return NextResponse.json({ error: 'id or all is required' }, { status: 400 })
  }
  run(`UPDATE alerts SET read_at = ? WHERE id = ?`, isoNow(), body.id)
  return NextResponse.json({ ok: true, id: body.id })
}
