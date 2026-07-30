/**
 * The worker process. Owns Chrome, drains the queue, runs scheduled work.
 *
 * Two lanes run side by side: a small pool of HTTP jobs and exactly one browser job.
 * That is what lets a twelve-store search finish in about the time the browser stores
 * take rather than the sum of all twelve, while still never opening two contexts.
 */
import { openDb } from '@hub/db'
import { allStores } from '@hub/stores'
import { Queue, type Lane } from './queue.js'
import { Repo } from './repo.js'
import { handleJob, type HandlerDeps } from './handlers.js'
import { createRuntime } from './runtime.js'
import { runScheduler } from './scheduler.js'

const IDLE_SLEEP_MS = 750

async function main(): Promise<void> {
  const { config, browser, pacer } = createRuntime()
  const db = openDb(config.databaseUrl)
  const repo = new Repo(db)
  const queue = new Queue(db, { leaseMs: config.jobLeaseMs, maxAttempts: config.jobMaxAttempts })
  const deps: HandlerDeps = { db, repo, browser, pacer, config }

  // Restore heat so a restart does not forget that a store pushed back.
  for (const [storeId, heat] of Object.entries(repo.heatByStore())) {
    pacer.prime(storeId as never, heat)
  }

  let running = true
  const shutdown = async (signal: string) => {
    if (!running) return
    running = false
    console.log(`\n${signal}: draining`)
    // Hand back anything still leased so nothing is stranded for a lease period.
    queue.releaseAll()
    await browser.close()
    db.$raw.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  console.log(
    `worker up: ${allStores().length} stores, ${config.httpConcurrency} http slots + 1 browser slot`,
  )
  console.log(`database ${config.databaseUrl}, profiles ${config.profilesDir}`)

  const lanes: Array<Promise<void>> = []
  for (let i = 0; i < config.httpConcurrency; i += 1) {
    lanes.push(drain('http', () => running, queue, deps, `http-${i + 1}`))
  }
  lanes.push(drain('browser', () => running, queue, deps, 'browser'))
  lanes.push(runScheduler({ db, repo, queue, isRunning: () => running }))

  await Promise.all(lanes)
}

/**
 * One lane worker. Claims, runs, and settles jobs until shutdown.
 *
 * The browser lane remembers the store it last served and asks the queue to prefer that
 * store, so a warm context gets reused instead of being torn down and relaunched.
 */
async function drain(
  lane: Lane,
  isRunning: () => boolean,
  queue: Queue,
  deps: HandlerDeps,
  label: string,
): Promise<void> {
  let lastStore: string | null = null

  while (isRunning()) {
    const job = queue.claim(lane, { preferStore: lane === 'browser' ? lastStore : null })

    if (job === null) {
      await sleep(IDLE_SLEEP_MS)
      continue
    }

    lastStore = job.storeId
    // A hand-driven session takes as long as the person takes; the heartbeat is what stops
    // the lease expiring and another worker stealing the job mid-CAPTCHA.
    const heartbeatMs = job.type === 'interactive.session' ? 10_000 : 30_000
    const heartbeat = setInterval(() => queue.heartbeat(job.id), heartbeatMs)
    heartbeat.unref?.()

    try {
      await handleJob(deps, job.payload)
      queue.complete(job.id)
    } catch (err) {
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      const outcome = queue.fail(job, message)
      console.error(`[${label}] job ${job.id} ${job.type} ${outcome}: ${message}`)
    } finally {
      clearInterval(heartbeat)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
