/**
 * pnpm login                 — pick stores from a menu, log in to each in turn
 * pnpm login mercadolivre    — go straight to one store
 * pnpm unblock centauro      — same window, for clearing a CAPTCHA
 *
 * A window opens, you do whatever the store asks — password, 2FA, CAPTCHA, "is this you?" —
 * and press Enter here. Nothing about the login is automated, deliberately: it cannot be
 * done reliably, and a human-paced first session is the least suspicious thing an account
 * can do.
 *
 * If the worker is running it already holds the browser profile, so the request is handed to
 * it instead and the window still appears. Either way you only ever see one window.
 */
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { openDb, type Db } from '@hub/db'
import { allStores, getStore, type StoreAdapter } from '@hub/stores'
import { loadConfig } from '@hub/config'
import { createRuntime } from '../runtime.js'
import { Queue } from '../queue.js'
import {
  getInteractive,
  profileInUse,
  requestInteractive,
  runInteractiveSession,
  setInteractive,
  type InteractiveMode,
} from '../interactive.js'

interface StoreStatus {
  store: StoreAdapter
  seeded: boolean
  verdict: string
  reason: string | null
}

async function statuses(db: Db, profilesDir: string): Promise<StoreStatus[]> {
  const health = db.$raw
    .prepare(
      `SELECT store_id AS storeId, verdict, reason FROM store_health h
        WHERE h.id = (SELECT id FROM store_health WHERE store_id = h.store_id
                       ORDER BY observed_at DESC, id DESC LIMIT 1)`,
    )
    .all() as Array<{ storeId: string; verdict: string; reason: string | null }>
  const byStore = new Map(health.map((h) => [h.storeId, h]))

  const out: StoreStatus[] = []
  for (const store of allStores()) {
    out.push({
      store,
      seeded: await hasSession(profilesDir, store.id),
      verdict: byStore.get(store.id)?.verdict ?? 'unknown',
      reason: byStore.get(store.id)?.reason ?? null,
    })
  }
  return out
}

async function hasSession(profilesDir: string, storeId: string): Promise<boolean> {
  const { access } = await import('node:fs/promises')
  const { join } = await import('node:path')
  for (const candidate of [
    join(profilesDir, storeId, 'Default', 'Cookies'),
    join(profilesDir, storeId, 'Cookies'),
  ]) {
    try {
      await access(candidate)
      return true
    } catch {
      /* keep looking */
    }
  }
  return false
}

function label(status: StoreStatus): string {
  const bits: string[] = []
  if (status.store.session === 'never') bits.push('never logs in')
  else bits.push(status.seeded ? 'session saved' : 'no session')
  if (status.verdict === 'broken') bits.push(`red: ${status.reason ?? 'unknown'}`)
  else if (status.verdict === 'ok') bits.push('working')
  return bits.join(' · ')
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const mode: InteractiveMode = argv.includes('--unblock') ? 'unblock' : 'login'
  const named = argv.filter((a) => !a.startsWith('--'))

  const config = loadConfig()
  const db = openDb(config.databaseUrl)
  const rl = createInterface({ input: stdin, output: stdout })

  try {
    const all = await statuses(db, config.profilesDir)
    let chosen: StoreAdapter[]

    if (named.length > 0) {
      chosen = []
      for (const id of named) {
        const store = getStore(id)
        if (store === undefined) {
          console.error(`unknown store: ${id}`)
          console.error(`known: ${allStores().map((s) => s.id).join(', ')}`)
          return 2
        }
        chosen.push(store)
      }
    } else {
      console.log(mode === 'login' ? '\nlog in to which stores?\n' : '\nunblock which stores?\n')
      all.forEach((status, index) => {
        const n = String(index + 1).padStart(2)
        console.log(`  ${n}. ${status.store.label.padEnd(16)} ${label(status)}`)
      })
      console.log('')

      // Without a terminal there is nobody to answer, and nobody to drive the browser
      // either. Print the status and say where the buttons are.
      if (!stdin.isTTY) {
        console.log('  not a terminal — pass a store id, or use the buttons in the web app.')
        return 0
      }
      console.log('  type numbers (e.g. "1 3 5"), a store id, "faltando" for the ones with no')
      console.log('  session, "vermelhos" for the red ones, "todos" for everything, or Enter to quit.')
      const answer = (await rl.question('\n> ')).trim().toLowerCase()

      if (answer === '') return 0

      if (answer === 'todos' || answer === 'all') {
        chosen = all.filter((s) => s.store.session !== 'never').map((s) => s.store)
      } else if (answer === 'faltando' || answer === 'missing') {
        chosen = all
          .filter((s) => s.store.session !== 'never' && !s.seeded)
          .map((s) => s.store)
      } else if (answer === 'vermelhos' || answer === 'red') {
        chosen = all.filter((s) => s.verdict === 'broken').map((s) => s.store)
      } else {
        chosen = []
        for (const token of answer.split(/[\s,]+/).filter(Boolean)) {
          const index = Number.parseInt(token, 10)
          const picked = Number.isFinite(index) ? all[index - 1]?.store : getStore(token)
          if (picked === undefined) {
            console.error(`did not understand: ${token}`)
            return 2
          }
          chosen.push(picked)
        }
      }
    }

    if (chosen.length === 0) {
      console.log('nothing to do.')
      return 0
    }

    console.log(`\n${chosen.length} store(s): ${chosen.map((s) => s.label).join(', ')}`)

    let failures = 0
    for (const store of chosen) {
      console.log(`\n─── ${store.label} ───`)

      if (store.session === 'never' && mode === 'login') {
        console.log(
          `skipped: ${store.label} is scraped logged out on purpose (highest ban risk).`,
        )
        continue
      }

      const sessionId = requestInteractive(db, { storeId: store.id, mode })
      const busy = await profileInUse(config.profilesDir, store.id)

      if (busy) {
        // The worker holds this profile. Hand it the job — it will open the window.
        const queue = new Queue(db, {
          leaseMs: config.jobLeaseMs,
          maxAttempts: 1,
        })
        queue.enqueue({
          type: 'interactive.session',
          lane: 'browser',
          storeId: store.id,
          payload: { type: 'interactive.session', sessionId, storeId: store.id, mode },
          priority: -10,
        })
        console.log('the worker is using this profile — asked it to open the window for you.')
        console.log('waiting for the window…')

        const ready = await waitForStatus(db, sessionId, ['waiting', 'failed', 'done'], 120_000)
        if (ready !== 'waiting') {
          console.error(`could not open a window: ${getInteractive(db, sessionId)?.message ?? ready}`)
          failures += 1
          continue
        }
        await rl.question(
          mode === 'login'
            ? 'log in in the window, then press Enter… '
            : 'solve the challenge in the window, then press Enter… ',
        )
        setInteractive(db, sessionId, { status: 'finishing' })
        const final = await waitForStatus(db, sessionId, ['done', 'failed'], 120_000)
        const row = getInteractive(db, sessionId)
        console.log(final === 'done' ? `✓ ${row?.message ?? 'ok'}` : `✗ ${row?.message ?? 'failed'}`)
        if (final !== 'done') failures += 1
        continue
      }

      // Nothing else holds the profile: open the window here.
      const { browser, pacer } = createRuntime({ headless: false })
      try {
        // The prompt and the session run together: runInteractiveSession blocks until the
        // row says 'finishing', and the row is what the answer sets. Awaiting the question
        // first would mean the window never opens; awaiting the session first would mean
        // the prompt never appears.
        const ask = rl
          .question(
            mode === 'login'
              ? '\nlog in in the window that just opened, then press Enter… '
              : '\nsolve the challenge in the window that just opened, then press Enter… ',
          )
          .then(() => setInteractive(db, sessionId, { status: 'finishing' }))
          .catch(() => undefined)

        await runInteractiveSession(
          { db, browser, pacer },
          { sessionId, storeId: store.id, mode },
        )
        await ask

        const row = getInteractive(db, sessionId)
        const ok = row?.outcome === 'ok'
        console.log(ok ? `✓ ${row?.message ?? 'ok'}` : `✗ ${row?.message ?? 'failed'}`)
        if (!ok) failures += 1
      } finally {
        await browser.close()
      }
    }

    console.log(
      failures === 0
        ? `\nall done. run: pnpm verify:stores ${chosen.map((s) => s.id).join(' ')}`
        : `\n${failures} store(s) did not confirm — see the messages above.`,
    )
    return failures === 0 ? 0 : 1
  } finally {
    rl.close()
    db.$raw.close()
  }
}

async function waitForStatus(
  db: Db,
  sessionId: number,
  wanted: string[],
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = getInteractive(db, sessionId)
    if (row !== undefined && wanted.includes(row.status)) return row.status
    await new Promise((r) => setTimeout(r, 500))
  }
  return 'timeout'
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
