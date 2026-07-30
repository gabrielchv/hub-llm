import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getStore } from '@hub/stores'
import { all, isoNow, one, run } from '../../../lib/store'

/**
 * Hand-driven browser sessions, driven from the UI.
 *
 * POST { storeId, mode }  — ask the worker to open a window on the machine's screen
 * POST { id, action }     — "terminei" (done) or "cancelar"
 * GET                     — what is currently open, for the banner
 *
 * The web app never opens a browser itself: the worker owns Chrome and the store profiles.
 * This endpoint only writes the request and lets the worker act on it, which is also why it
 * works when the app is open on a phone while the window appears on the box.
 */

const openSchema = z.object({
  storeId: z.string(),
  mode: z.enum(['login', 'unblock']).default('login'),
})

const actionSchema = z.object({
  id: z.number().int(),
  action: z.enum(['finish', 'cancel']),
})

interface SessionRow {
  id: number
  storeId: string
  mode: string
  status: string
  message: string | null
  outcome: string | null
  createdAt: string
}

export async function GET(): Promise<NextResponse> {
  const openRows = all<SessionRow>(
    `SELECT id, store_id AS storeId, mode, status, message, outcome, created_at AS createdAt
       FROM interactive_sessions
      WHERE status IN ('requested','opening','waiting','finishing')
      ORDER BY created_at DESC`,
  )
  const recent = all<SessionRow>(
    `SELECT id, store_id AS storeId, mode, status, message, outcome, created_at AS createdAt
       FROM interactive_sessions
      WHERE status IN ('done','failed','cancelled')
      ORDER BY created_at DESC LIMIT 5`,
  )
  return NextResponse.json({ open: openRows, recent })
}

export async function POST(request: Request): Promise<NextResponse> {
  const body = await request.json().catch(() => null)

  const action = actionSchema.safeParse(body)
  if (action.success) {
    const row = one<SessionRow>(
      `SELECT id, status FROM interactive_sessions WHERE id = ?`,
      action.data.id,
    )
    if (row === undefined) return NextResponse.json({ error: 'no such session' }, { status: 404 })

    run(
      `UPDATE interactive_sessions SET status = ?, updated_at = ? WHERE id = ?`,
      action.data.action === 'finish' ? 'finishing' : 'cancelled',
      isoNow(),
      action.data.id,
    )
    return NextResponse.json({ ok: true, id: action.data.id })
  }

  const open = openSchema.safeParse(body)
  if (!open.success) {
    return NextResponse.json(
      { error: 'expected { storeId, mode } or { id, action }' },
      { status: 400 },
    )
  }

  const store = getStore(open.data.storeId)
  if (store === undefined) {
    return NextResponse.json({ error: `unknown store: ${open.data.storeId}` }, { status: 400 })
  }
  if (store.session === 'never' && open.data.mode === 'login') {
    return NextResponse.json(
      {
        error:
          `${store.label} is deliberately scraped logged out — it carries the highest ` +
          `account-ban risk of the set.`,
      },
      { status: 400 },
    )
  }

  // One window at a time per store: a second request would fight for the same profile.
  const existing = one<SessionRow>(
    `SELECT id FROM interactive_sessions
      WHERE store_id = ? AND status IN ('requested','opening','waiting','finishing')
      ORDER BY id DESC LIMIT 1`,
    store.id,
  )
  if (existing !== undefined) {
    return NextResponse.json({ id: existing.id, storeId: store.id, alreadyOpen: true })
  }

  const inserted = run(
    `INSERT INTO interactive_sessions (store_id, mode, status, message)
     VALUES (?, ?, 'requested', 'esperando a janela do navegador abrir')`,
    store.id,
    open.data.mode,
  )
  const sessionId = inserted.lastInsertRowid

  // Browser lane: the window must not share Chrome with a running scrape.
  // Negative priority so it jumps ahead of queued searches — a person is waiting.
  run(
    `INSERT INTO jobs (type, lane, store_id, payload, status, priority, max_attempts, run_after, created_at)
     VALUES ('interactive.session', 'browser', ?, ?, 'queued', -10, 1, ?, ?)`,
    store.id,
    JSON.stringify({
      type: 'interactive.session',
      sessionId,
      storeId: store.id,
      mode: open.data.mode,
    }),
    isoNow(),
    isoNow(),
  )

  return NextResponse.json({ id: sessionId, storeId: store.id, mode: open.data.mode })
}
