import { and, eq, lte, or, isNull } from 'drizzle-orm'
import { isoNow, watches, type Db } from '@hub/db'
import { allStores } from '@hub/stores'
import type { Queue } from './queue.js'
import type { Repo } from './repo.js'

/**
 * Scheduled work: watch runs, the nightly live smoke, and cache pruning.
 *
 * Everything is enqueued as an ordinary job rather than executed here, so scheduled
 * work goes through the same pacing, heat and session machinery as user traffic. A
 * nightly verification that bypassed those would not be testing what actually runs.
 */

const TICK_MS = 60_000
/** Local hour at which the nightly store verification is queued. */
const NIGHTLY_HOUR = 4

export interface SchedulerDeps {
  db: Db
  repo: Repo
  queue: Queue
  isRunning: () => boolean
  now?: () => Date
}

export async function runScheduler(deps: SchedulerDeps): Promise<void> {
  const now = deps.now ?? (() => new Date())
  let lastNightlyDay = ''

  while (deps.isRunning()) {
    try {
      enqueueDueWatches(deps)

      const t = now()
      const day = t.toISOString().slice(0, 10)
      if (t.getHours() === NIGHTLY_HOUR && day !== lastNightlyDay) {
        lastNightlyDay = day
        enqueueNightlyVerification(deps)
      }

      deps.repo.pruneCache()
    } catch (err) {
      console.error('scheduler tick failed:', err)
    }
    await sleep(TICK_MS)
  }
}

/** Watches whose interval has elapsed. */
export function enqueueDueWatches(deps: SchedulerDeps): number {
  const nowIso = isoNow()
  const due = deps.db
    .select()
    .from(watches)
    .where(
      and(
        eq(watches.active, true),
        or(
          isNull(watches.lastRunAt),
          // interval_minutes converted to a cutoff timestamp in SQL keeps this a
          // single query rather than a read-then-filter in JS.
          lte(watches.lastRunAt, isoNow(-60_000)),
        ),
      ),
    )
    .all()

  let queued = 0
  for (const watch of due) {
    const intervalMs = watch.intervalMinutes * 60_000
    const lastRun = watch.lastRunAt === null ? 0 : Date.parse(watch.lastRunAt)
    if (Date.now() - lastRun < intervalMs) continue

    deps.queue.enqueue({
      type: 'watch.run',
      lane: 'http',
      payload: { type: 'watch.run', watchId: watch.id },
      priority: 5,
    })
    deps.db.update(watches).set({ lastRunAt: nowIso }).where(eq(watches.id, watch.id)).run()
    queued += 1
  }
  return queued
}

/** One verify job per store, spread out so the nightly run is not a burst. */
export function enqueueNightlyVerification(deps: SchedulerDeps): number {
  const stores = allStores()
  stores.forEach((store, index) => {
    deps.queue.enqueue({
      type: 'verify.store',
      lane: store.transport[0] === 'http' ? 'http' : 'browser',
      storeId: store.id,
      payload: { type: 'verify.store', storeId: store.id, query: verificationQuery(store.id) },
      priority: 9,
      // Two minutes apart: the nightly run should look like a person browsing.
      runAfter: isoNow(index * 120_000),
    })
  })
  console.log(`nightly verification queued for ${stores.length} stores`)
  return stores.length
}

/** Queries each store's own catalogue can answer. */
function verificationQuery(storeId: string): string {
  switch (storeId) {
    case 'kabum':
      return 'ssd 1tb'
    case 'amazon':
      return 'vans half cab'
    case 'magalu':
    case 'casasbahia':
      return 'fone bluetooth'
    default:
      return 'tenis vans'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
