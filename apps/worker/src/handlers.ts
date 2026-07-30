import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { isoNow, searches, type Db } from '@hub/db'
import type { Config } from '@hub/config'
import { getStore, type StoreAdapter } from '@hub/stores'
import { fetchStorePage, scrubCapture, type BrowserPool, type Pacer } from '@hub/scrape'
import type { JobPayload, Product, Verdict } from '@hub/schema'
import { Repo } from './repo.js'

/**
 * Job handlers. One function per job type, each returning the outcome the queue needs
 * and leaving a record of what happened in the database.
 */

export interface HandlerDeps {
  db: Db
  repo: Repo
  browser: BrowserPool
  pacer: Pacer
  config: Config
}

export interface StoreFetchOutcome {
  storeId: string
  verdict: Verdict
  products: Product[]
  transport: string
  escalated: boolean
  latencyMs: number
  fromCache: boolean
  capturePath: string | null
}

/**
 * Fetch one store page, persist what came back, and record health.
 *
 * A failed fetch is not an exception: the store goes red with a typed reason and the
 * capture is kept on disk so the repair agent has evidence to work from. Only the
 * transport throwing unexpectedly is an error the queue should retry.
 */
export async function runStoreFetch(
  deps: HandlerDeps,
  args: { storeId: string; query: string; page: number; useCache?: boolean },
): Promise<StoreFetchOutcome> {
  const { repo, browser, pacer, config } = deps
  const store = getStore(args.storeId)

  if (store === undefined) {
    const verdict: Verdict = {
      status: 'broken',
      reason: 'not_implemented',
      detail: `no adapter for ${args.storeId}`,
      resultCount: 0,
      nullRates: {},
    }
    repo.recordHealth({
      storeId: args.storeId,
      verdict,
      latencyMs: 0,
      transport: 'none',
      heat: 'cool',
      escalated: false,
    })
    return {
      storeId: args.storeId,
      verdict,
      products: [],
      transport: 'none',
      escalated: false,
      latencyMs: 0,
      fromCache: false,
      capturePath: null,
    }
  }

  const cacheKey = `${store.id}|${args.query}|${args.page}`
  if (args.useCache !== false) {
    const cached = repo.cacheGet(cacheKey)
    if (cached !== null) {
      return {
        storeId: store.id,
        verdict: {
          status: 'ok',
          reason: null,
          detail: 'served from cache',
          resultCount: cached.length,
          nullRates: {},
        },
        products: cached,
        transport: 'cache',
        escalated: false,
        latencyMs: 0,
        fromCache: true,
        capturePath: null,
      }
    }
  }

  // A store that needs a seeded session must say so rather than scrape logged out and
  // return prices that look right and are not.
  if (store.session === 'required' && !(await hasSeededProfile(config.profilesDir, store.id))) {
    const verdict: Verdict = {
      status: 'broken',
      reason: 'no_session',
      detail: `no seeded profile — run: pnpm seed:login ${store.id}`,
      resultCount: 0,
      nullRates: {},
    }
    repo.recordHealth({
      storeId: store.id,
      verdict,
      latencyMs: 0,
      transport: 'none',
      heat: pacer.heatOf(store.id),
      escalated: false,
    })
    return {
      storeId: store.id,
      verdict,
      products: [],
      transport: 'none',
      escalated: false,
      latencyMs: 0,
      fromCache: false,
      capturePath: null,
    }
  }

  const startedAt = Date.now()
  const result = await fetchStorePage(store, { query: args.query, page: args.page }, {
    browser,
    pacer,
  })
  const latencyMs = Date.now() - startedAt

  let capturePath: string | null = null
  if (result.parse.verdict.status !== 'ok') {
    capturePath = await keepCapture(config.capturesDir, store.id, result.capture)
  }

  if (result.parse.products.length > 0) {
    repo.upsertMany(result.parse.products, result.parse.verdict.status)
  }

  if (result.parse.verdict.status === 'ok') {
    repo.cachePut(cacheKey, store.id, result.parse.products, config.resultTtlMs)
  }

  repo.recordHealth({
    storeId: store.id,
    verdict: result.parse.verdict,
    latencyMs,
    transport: result.transportUsed,
    heat: pacer.heatOf(store.id),
    escalated: result.escalated,
    capturePath,
  })

  raiseHealthAlerts(repo, store, result.parse.verdict, capturePath)

  return {
    storeId: store.id,
    verdict: result.parse.verdict,
    products: result.parse.products,
    transport: result.transportUsed,
    escalated: result.escalated,
    latencyMs,
    fromCache: false,
    capturePath,
  }
}

/**
 * Drift monitor: a store that has been failing across a rolling window raises one
 * alert, not one per fetch, and a recovery clears the state by raising its own.
 */
function raiseHealthAlerts(
  repo: Repo,
  store: StoreAdapter,
  verdict: Verdict,
  capturePath: string | null,
): void {
  if (verdict.status === 'broken') {
    const recent = repo.recentHealth(store.id, 5)
    const failing = recent.filter((r) => r.verdict === 'broken').length
    // Two consecutive failures, so one transient challenge stays quiet.
    if (failing >= 2 && !repo.hasRecentAlert('store_broken', store.id)) {
      repo.raiseAlert({
        type: 'store_broken',
        storeId: store.id,
        title: `${store.label} is not returning results`,
        body: `${verdict.reason ?? 'unknown'}: ${verdict.detail ?? ''}`,
        payload: { reason: verdict.reason, capturePath, action: actionFor(verdict.reason) },
      })
    }
    return
  }

  if (verdict.status === 'ok') {
    const recent = repo.recentHealth(store.id, 3)
    const wasBroken = recent.slice(1).some((r) => r.verdict === 'broken')
    if (wasBroken && !repo.hasRecentAlert('store_recovered', store.id, 60 * 60 * 1000)) {
      repo.raiseAlert({
        type: 'store_recovered',
        storeId: store.id,
        title: `${store.label} is working again`,
        body: `${verdict.resultCount} results`,
      })
    }
  }
}

/** Every failure reason maps to exactly one thing the user can do about it. */
export function actionFor(reason: Verdict['reason']): string {
  switch (reason) {
    case 'no_session':
    case 'session_expired':
      return 'reseed the login for this store'
    case 'challenge':
    case 'blocked':
      return 'wait for the store to cool down; pacing has already backed off'
    case 'layout_changed':
    case 'irrelevant_results':
    case 'parse_error':
      return 'review the repair patch for this adapter'
    case 'timeout':
    case 'http_error':
      return 'retry; the store or the connection was unavailable'
    case 'not_implemented':
      return 'this store has no adapter yet'
    default:
      return 'no action needed'
  }
}

/** Keep the raw capture that produced a failure: it is the repair agent's input. */
async function keepCapture(
  dir: string,
  storeId: string,
  capture: unknown,
): Promise<string | null> {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(dir, storeId)
    await mkdir(target, { recursive: true })
    const file = join(target, `${stamp}.capture.json`)
    await writeFile(file, JSON.stringify(scrubCapture(capture as never), null, 2), 'utf8')
    return file
  } catch {
    return null
  }
}

async function hasSeededProfile(profilesDir: string, storeId: string): Promise<boolean> {
  const { stat } = await import('node:fs/promises')
  try {
    // launchPersistentContext writes this once a real session exists.
    await stat(join(profilesDir, storeId, 'Default', 'Cookies'))
    return true
  } catch {
    try {
      await stat(join(profilesDir, storeId, 'Cookies'))
      return true
    } catch {
      return false
    }
  }
}

/** Mark a search finished once all its store jobs have settled. */
export function finishSearch(db: Db, searchId: number, resultCount: number): void {
  db.update(searches)
    .set({ status: 'done', finishedAt: isoNow(), resultCount })
    .where(eq(searches.id, searchId))
    .run()
}

export async function handleJob(deps: HandlerDeps, payload: JobPayload): Promise<void> {
  switch (payload.type) {
    case 'search.store': {
      await runStoreFetch(deps, {
        storeId: payload.storeId,
        query: payload.query,
        page: payload.page,
      })
      return
    }
    case 'verify.store': {
      // Verification always goes live: cached results would defeat the point.
      await runStoreFetch(deps, {
        storeId: payload.storeId,
        query: payload.query,
        page: 1,
        useCache: false,
      })
      return
    }
    case 'watch.run':
    case 'medic.diagnose':
      // Handled by the agent layer; the queue records them for observability.
      return
    default: {
      const exhaustive: never = payload
      throw new Error(`unhandled job payload: ${JSON.stringify(exhaustive)}`)
    }
  }
}
