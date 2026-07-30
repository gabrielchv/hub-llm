import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm'
import { isoNow, jobs, type Db } from '@hub/db'
import type { JobPayload, JobType, Transport } from '@hub/schema'

/**
 * SQLite-backed job queue.
 *
 * A claim is a lease with a heartbeat: a worker that dies mid-job lets the lease
 * expire and the job returns to the queue, rather than being stranded in `running`
 * forever. That is the property that makes a slow multi-store scrape safe to restart.
 *
 * Two lanes. `http` jobs run concurrently in a small pool; `browser` jobs run one at a
 * time, which is how browser-concurrency-1 is enforced by topology rather than by a
 * lock that shared code has to remember to take.
 */

export type Lane = Transport

export interface Job {
  id: number
  type: JobType
  lane: Lane
  storeId: string | null
  payload: JobPayload
  attempts: number
  maxAttempts: number
}

export interface EnqueueArgs {
  type: JobType
  lane: Lane
  payload: JobPayload
  storeId?: string | null
  priority?: number
  maxAttempts?: number
  runAfter?: string
}

export class Queue {
  constructor(
    private readonly db: Db,
    private readonly opts: { leaseMs: number; maxAttempts: number },
  ) {}

  enqueue(args: EnqueueArgs): number {
    const row = this.db
      .insert(jobs)
      .values({
        type: args.type,
        lane: args.lane,
        storeId: args.storeId ?? null,
        payload: args.payload as unknown as string,
        priority: args.priority ?? 0,
        maxAttempts: args.maxAttempts ?? this.opts.maxAttempts,
        runAfter: args.runAfter ?? isoNow(),
      })
      .returning({ id: jobs.id })
      .all()
    return row[0]?.id ?? -1
  }

  enqueueMany(items: EnqueueArgs[]): number[] {
    return this.db.transaction(() => items.map((i) => this.enqueue(i)))
  }

  /**
   * Claim the next runnable job in a lane.
   *
   * Runs as one immediate transaction so two workers cannot claim the same row: the
   * SELECT and the UPDATE are atomic together, which a plain read-then-write is not.
   */
  claim(lane: Lane, opts: { preferStore?: string | null } = {}): Job | null {
    return this.db.transaction((tx) => {
      const now = isoNow()
      const candidates = tx
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.lane, lane),
            lte(jobs.runAfter, now),
            or(
              eq(jobs.status, 'queued'),
              // A running job whose lease expired is up for grabs again.
              and(eq(jobs.status, 'running'), lte(jobs.leaseUntil, now)),
            ),
          ),
        )
        .orderBy(asc(jobs.priority), asc(jobs.id))
        .limit(25)
        .all()

      if (candidates.length === 0) return null

      // Prefer a job for the store whose browser context is already warm, so a
      // multi-store search visits each profile once instead of reopening it.
      const preferred =
        opts.preferStore != null
          ? candidates.find((c) => c.storeId === opts.preferStore)
          : undefined
      const chosen = preferred ?? candidates[0]
      if (chosen === undefined) return null

      const updated = tx
        .update(jobs)
        .set({
          status: 'running',
          attempts: chosen.attempts + 1,
          leaseUntil: isoNow(this.opts.leaseMs),
          heartbeatAt: isoNow(),
        })
        .where(and(eq(jobs.id, chosen.id), eq(jobs.attempts, chosen.attempts)))
        .returning({ id: jobs.id })
        .all()

      // Lost the race to another worker; the caller simply asks again.
      if (updated.length === 0) return null

      return {
        id: chosen.id,
        type: chosen.type as JobType,
        lane: chosen.lane as Lane,
        storeId: chosen.storeId,
        payload: chosen.payload as unknown as JobPayload,
        attempts: chosen.attempts + 1,
        maxAttempts: chosen.maxAttempts,
      }
    })
  }

  /** Extend the lease on a long job so it is not reclaimed while still working. */
  heartbeat(jobId: number): void {
    this.db
      .update(jobs)
      .set({ heartbeatAt: isoNow(), leaseUntil: isoNow(this.opts.leaseMs) })
      .where(eq(jobs.id, jobId))
      .run()
  }

  complete(jobId: number): void {
    this.db
      .update(jobs)
      .set({ status: 'done', finishedAt: isoNow(), leaseUntil: null, lastError: null })
      .where(eq(jobs.id, jobId))
      .run()
  }

  /**
   * Record a failure. Retries back off, and a job that exhausts its attempts is parked
   * as failed with its error kept — the capture stays on disk for the repair agent.
   */
  fail(job: Job, error: string): 'retry' | 'failed' {
    const exhausted = job.attempts >= job.maxAttempts
    if (exhausted) {
      this.db
        .update(jobs)
        .set({
          status: 'failed',
          finishedAt: isoNow(),
          leaseUntil: null,
          lastError: error.slice(0, 2000),
        })
        .where(eq(jobs.id, job.id))
        .run()
      return 'failed'
    }

    const backoffMs = Math.min(60_000, 2_000 * 2 ** (job.attempts - 1))
    this.db
      .update(jobs)
      .set({
        status: 'queued',
        leaseUntil: null,
        lastError: error.slice(0, 2000),
        runAfter: isoNow(backoffMs),
      })
      .where(eq(jobs.id, job.id))
      .run()
    return 'retry'
  }

  /** Queue depth per lane and status, for the UI and for tests. */
  stats(): Array<{ lane: string; status: string; count: number }> {
    return this.db
      .select({
        lane: jobs.lane,
        status: jobs.status,
        count: sql<number>`count(*)`.as('count'),
      })
      .from(jobs)
      .groupBy(jobs.lane, jobs.status)
      .all()
  }

  /** Jobs belonging to one search, so the web app can report progress. */
  progressFor(searchId: number): { total: number; done: number; failed: number } {
    const rows = this.db
      .select({ status: jobs.status, payload: jobs.payload })
      .from(jobs)
      .where(eq(jobs.type, 'search.store'))
      .all()
    const mine = rows.filter((r) => {
      const p = r.payload as unknown as { searchId?: number }
      return p?.searchId === searchId
    })
    return {
      total: mine.length,
      done: mine.filter((r) => r.status === 'done').length,
      failed: mine.filter((r) => r.status === 'failed').length,
    }
  }

  /** Release any lease this process still holds, so a clean shutdown loses nothing. */
  releaseAll(): void {
    this.db
      .update(jobs)
      .set({ status: 'queued', leaseUntil: null })
      .where(and(eq(jobs.status, 'running'), isNull(jobs.finishedAt)))
      .run()
  }
}
