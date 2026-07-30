import { beforeEach, describe, expect, it } from 'vitest'
import { openDb, type Db } from '@hub/db'
import { Queue } from '../src/queue.js'

/**
 * The queue is the part that has to survive a crash, so these tests exercise the
 * lease semantics directly rather than trusting them.
 */
describe('Queue', () => {
  let db: Db
  let queue: Queue

  const payload = (storeId: string) =>
    ({ type: 'search.store', searchId: 1, storeId, query: 'ssd 1tb', page: 1 }) as const

  beforeEach(() => {
    db = openDb(':memory:')
    queue = new Queue(db, { leaseMs: 60_000, maxAttempts: 3 })
  })

  it('enqueues and claims in order', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('amazon'), storeId: 'amazon' })

    expect(queue.claim('http')?.storeId).toBe('kabum')
    expect(queue.claim('http')?.storeId).toBe('amazon')
    expect(queue.claim('http')).toBeNull()
  })

  it('keeps lanes separate so browser work never runs concurrently with itself', () => {
    queue.enqueue({ type: 'search.store', lane: 'browser', payload: payload('olx'), storeId: 'olx' })
    expect(queue.claim('http')).toBeNull()
    expect(queue.claim('browser')?.storeId).toBe('olx')
  })

  it('prefers a job for the store whose context is already warm', () => {
    queue.enqueue({ type: 'search.store', lane: 'browser', payload: payload('olx'), storeId: 'olx' })
    queue.enqueue({ type: 'search.store', lane: 'browser', payload: payload('netshoes'), storeId: 'netshoes' })

    const claimed = queue.claim('browser', { preferStore: 'netshoes' })
    expect(claimed?.storeId).toBe('netshoes')
  })

  it('does not hand the same job to two workers', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    const a = queue.claim('http')
    const b = queue.claim('http')
    expect(a).not.toBeNull()
    expect(b).toBeNull()
  })

  it('reclaims a job whose lease expired, so a dead worker strands nothing', () => {
    const shortLease = new Queue(db, { leaseMs: -1_000, maxAttempts: 3 })
    shortLease.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })

    const first = shortLease.claim('http')
    expect(first).not.toBeNull()
    // Lease already in the past: the job is available again.
    const second = shortLease.claim('http')
    expect(second?.id).toBe(first?.id)
    expect(second?.attempts).toBe(2)
  })

  it('does not reclaim a job whose lease is still valid', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    queue.claim('http')
    expect(queue.claim('http')).toBeNull()
  })

  it('retries with backoff until attempts are exhausted, then parks the job', () => {
    queue.enqueue({
      type: 'search.store',
      lane: 'http',
      payload: payload('kabum'),
      storeId: 'kabum',
      maxAttempts: 2,
    })

    const first = queue.claim('http')!
    expect(queue.fail(first, 'boom')).toBe('retry')

    // Backoff puts it in the future, so it is not immediately claimable.
    expect(queue.claim('http')).toBeNull()

    const revived = new Queue(db, { leaseMs: 60_000, maxAttempts: 2 })
    db.$raw.prepare(`UPDATE jobs SET run_after = '2000-01-01T00:00:00.000Z'`).run()
    const second = revived.claim('http')!
    expect(second.attempts).toBe(2)
    expect(revived.fail(second, 'boom again')).toBe('failed')

    db.$raw.prepare(`UPDATE jobs SET run_after = '2000-01-01T00:00:00.000Z'`).run()
    expect(revived.claim('http')).toBeNull()
  })

  it('completing a job clears its lease and error', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    const job = queue.claim('http')!
    queue.complete(job.id)

    const row = db.$raw.prepare(`SELECT status, lease_until FROM jobs WHERE id = ?`).get(job.id) as {
      status: string
      lease_until: string | null
    }
    expect(row.status).toBe('done')
    expect(row.lease_until).toBeNull()
  })

  it('reports progress for one search', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('amazon'), storeId: 'amazon' })
    const job = queue.claim('http')!
    queue.complete(job.id)

    const progress = queue.progressFor(1)
    expect(progress.total).toBe(2)
    expect(progress.done).toBe(1)
  })

  it('releases held leases on shutdown', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    queue.claim('http')
    queue.releaseAll()
    expect(queue.claim('http')).not.toBeNull()
  })

  it('reports queue depth per lane', () => {
    queue.enqueue({ type: 'search.store', lane: 'http', payload: payload('kabum'), storeId: 'kabum' })
    queue.enqueue({ type: 'search.store', lane: 'browser', payload: payload('olx'), storeId: 'olx' })
    const stats = queue.stats()
    expect(stats.find((s) => s.lane === 'http')?.count).toBe(1)
    expect(stats.find((s) => s.lane === 'browser')?.count).toBe(1)
  })
})
