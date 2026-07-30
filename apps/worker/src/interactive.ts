import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { isoNow, type Db } from '@hub/db'
import { getStore } from '@hub/stores'
import type { BrowserPool, Pacer } from '@hub/scrape'

/**
 * Hand-driven browser sessions: log in, or clear a CAPTCHA.
 *
 * The row in `interactive_sessions` is the whole protocol. The UI (or the CLI) inserts one,
 * whoever owns Chrome opens a window and marks it `waiting`, the user drives the browser and
 * presses "done", and the opener verifies and records the outcome. Nobody needs a terminal
 * open, and nothing has to guess when the human finished.
 */

export type InteractiveMode = 'login' | 'unblock'

export interface InteractiveRow {
  id: number
  storeId: string
  mode: InteractiveMode
  status: string
  message: string | null
  outcome: string | null
  createdAt: string
}

/** Chrome writes this while a profile is open. Two contexts on one profile is a hard error. */
export async function profileInUse(profilesDir: string, storeId: string): Promise<boolean> {
  for (const marker of ['SingletonLock', 'SingletonCookie']) {
    try {
      await access(join(profilesDir, storeId, marker))
      return true
    } catch {
      /* not held */
    }
  }
  return false
}

export function requestInteractive(
  db: Db,
  args: { storeId: string; mode: InteractiveMode },
): number {
  const info = db.$raw
    .prepare(
      `INSERT INTO interactive_sessions (store_id, mode, status, message)
       VALUES (?, ?, 'requested', 'esperando a janela do navegador abrir')`,
    )
    .run(args.storeId, args.mode)
  return Number(info.lastInsertRowid)
}

export function getInteractive(db: Db, id: number): InteractiveRow | undefined {
  const row = db.$raw
    .prepare(
      `SELECT id, store_id AS storeId, mode, status, message, outcome, created_at AS createdAt
         FROM interactive_sessions WHERE id = ?`,
    )
    .get(id) as InteractiveRow | undefined
  return row
}

export function setInteractive(
  db: Db,
  id: number,
  patch: { status?: string; message?: string | null; outcome?: string | null },
): void {
  db.$raw
    .prepare(
      `UPDATE interactive_sessions
          SET status = coalesce(?, status),
              message = coalesce(?, message),
              outcome = coalesce(?, outcome),
              updated_at = ?
        WHERE id = ?`,
    )
    .run(patch.status ?? null, patch.message ?? null, patch.outcome ?? null, isoNow(), id)
}

/** Any session still in flight, so the UI can show what is open. */
export function openInteractiveSessions(db: Db): InteractiveRow[] {
  return db.$raw
    .prepare(
      `SELECT id, store_id AS storeId, mode, status, message, outcome, created_at AS createdAt
         FROM interactive_sessions
        WHERE status IN ('requested','opening','waiting','finishing')
        ORDER BY created_at DESC`,
    )
    .all() as InteractiveRow[]
}

/**
 * Run one hand-driven session to completion.
 *
 * Opens the window, tells the row it is `waiting`, then polls that same row until the user
 * presses "done" (status `finishing`) or cancels. The window stays open the whole time, so a
 * CAPTCHA can be solved at human speed — there is no timeout short enough to be annoying and
 * long enough to be useless, so the cap is fifteen minutes.
 */
export async function runInteractiveSession(
  deps: { db: Db; browser: BrowserPool; pacer: Pacer },
  args: { sessionId: number; storeId: string; mode: InteractiveMode },
): Promise<void> {
  const { db, browser, pacer } = deps
  const store = getStore(args.storeId)

  if (store === undefined) {
    setInteractive(db, args.sessionId, {
      status: 'failed',
      message: `sem adaptador para ${args.storeId}`,
      outcome: 'error',
    })
    return
  }

  if (store.session === 'never' && args.mode === 'login') {
    setInteractive(db, args.sessionId, {
      status: 'failed',
      message:
        `${store.label} é lida deslogada de propósito — é a loja com maior risco de ` +
        `banimento de conta. Login recusado.`,
      outcome: 'refused',
    })
    return
  }

  setInteractive(db, args.sessionId, {
    status: 'opening',
    message: 'abrindo uma janela do navegador…',
  })

  const result = await browser.openInteractive(store, {
    mode: args.mode,
    onReady: () => {
      setInteractive(db, args.sessionId, {
        status: 'waiting',
        message:
          args.mode === 'login'
            ? `Faça login na ${store.label} na janela que abriu e depois clique em "terminei".`
            : `Resolva o desafio da ${store.label} na janela que abriu e depois clique em "terminei".`,
      })
    },
    shouldFinish: () => {
      const row = getInteractive(db, args.sessionId)
      // 'cancelled' also ends the wait: the user closed it from the UI.
      return row === undefined || row.status === 'finishing' || row.status === 'cancelled'
    },
  })

  const row = getInteractive(db, args.sessionId)
  if (row?.status === 'cancelled') {
    setInteractive(db, args.sessionId, { message: 'cancelado', outcome: 'cancelled' })
    return
  }

  if (result.ok) {
    // A store that just let a human through should not still be paced as if it were angry.
    pacer.prime(store.id as never, 'cool')
    setInteractive(db, args.sessionId, {
      status: 'done',
      message: result.detail,
      outcome: 'ok',
    })
    return
  }

  setInteractive(db, args.sessionId, {
    status: 'failed',
    message: result.detail,
    outcome: 'failed',
  })
}
