import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { productSchema, STORE_IDS } from '@hub/schema'
import { allStores, pendingStoreIds, REGISTRY, resolveStores } from '@hub/stores'

/**
 * The conformance suite: one generated set of checks applied to every adapter in the
 * registry. Adding a store gets its tests for free, which is what keeps twelve
 * marketplaces maintainable — nobody has to remember to write these.
 */

const FIXTURES_ROOT = new URL('../../../fixtures/', import.meta.url).pathname
const MAX_FIXTURE_AGE_DAYS = 90
const PRODUCT_FIELDS = new Set(Object.keys(productSchema.shape))

describe('registry', () => {
  it('has at least one adapter', () => {
    expect(allStores().length).toBeGreaterThan(0)
  })

  it('keys match adapter ids', () => {
    for (const [key, store] of Object.entries(REGISTRY)) expect(key).toBe(store.id)
  })

  it('only contains ids declared in the schema', () => {
    for (const store of allStores()) expect(STORE_IDS).toContain(store.id)
  })

  it('reports unknown store ids instead of silently dropping them', () => {
    const { stores, unknown } = resolveStores(['amazon', 'nonesuch'])
    expect(unknown).toEqual(['nonesuch'])
    expect(stores.map((s) => s.id)).toEqual(['amazon'])
  })

  it('documents which schema ids still lack an adapter', () => {
    // Not a failure: pending stores are reported as not_implemented at runtime.
    const pending = pendingStoreIds()
    expect(Array.isArray(pending)).toBe(true)
  })
})

describe.each(allStores().map((s) => [s.id, s] as const))('adapter %s', (_id, store) => {
  it('builds an absolute https search URL', () => {
    const url = store.search({ query: 'vans half cab 40', page: 1 })
    expect(() => new URL(url)).not.toThrow()
    expect(url.startsWith('https://')).toBe(true)
  })

  it('encodes pt-BR queries without corrupting them', () => {
    const url = store.search({ query: 'tênis corrida masculino 42', page: 1 })
    expect(() => new URL(url)).not.toThrow()
    // The accented term must survive in some encoded form.
    const decoded = decodeURIComponent(url)
    expect(decoded.toLowerCase()).toContain('nis')
    expect(url).not.toContain(' ')
  })

  it('paginates to a different URL than page 1', () => {
    const p1 = store.search({ query: 'ssd 1tb', page: 1 })
    const p2 = store.search({ query: 'ssd 1tb', page: 2 })
    expect(p2).not.toBe(p1)
  })

  it('requires only fields that exist on Product', () => {
    for (const field of store.expect.required) expect(PRODUCT_FIELDS.has(field)).toBe(true)
  })

  it('requires at least title, price and url', () => {
    expect(store.expect.required).toContain('title')
    expect(store.expect.required).toContain('priceBrl')
    expect(store.expect.required).toContain('url')
  })

  it('sets a positive minResults so thin output is a failure, not an empty market', () => {
    expect(store.expect.minResults).toBeGreaterThan(0)
  })

  it('declares at least one reader and one transport', () => {
    expect(store.read.length).toBeGreaterThan(0)
    expect(store.transport.length).toBeGreaterThan(0)
  })

  it('declares a logged-in marker when a session is required', () => {
    if (store.session === 'required') {
      expect(store.loggedInMarker, `${store.id} needs loggedInMarker`).toBeTruthy()
      expect(store.loginUrl ?? store.homeUrl).toBeTruthy()
    }
  })

  it('declares a ready selector when the browser transport is available', () => {
    if (store.transport.includes('browser')) expect(store.ready).toBeTruthy()
  })

  it('has a home URL on the same registrable domain as its search URL', () => {
    const searchHost = new URL(store.search({ query: 'x', page: 1 })).host
    const homeHost = new URL(store.homeUrl).host
    const tail = (h: string) => h.split('.').slice(-3).join('.')
    expect(tail(searchHost).endsWith(tail(homeHost)) || tail(homeHost).endsWith(tail(searchHost))).toBe(
      true,
    )
  })

  it('has a committed fixture that is not stale', () => {
    const dir = join(FIXTURES_ROOT, store.id)
    expect(existsSync(dir), `no fixtures directory for ${store.id}`).toBe(true)
    const captures = readdirSync(dir).filter((f) => f.endsWith('.capture.json'))
    expect(captures.length, `no capture fixture for ${store.id}`).toBeGreaterThan(0)

    const newest = Math.max(...captures.map((f) => statSync(join(dir, f)).mtimeMs))
    const ageDays = (Date.now() - newest) / 86_400_000
    expect(ageDays, `${store.id} fixture is ${Math.round(ageDays)} days old`).toBeLessThan(
      MAX_FIXTURE_AGE_DAYS,
    )
  })

  it('has a golden beside every capture', () => {
    const dir = join(FIXTURES_ROOT, store.id)
    if (!existsSync(dir)) return
    for (const capture of readdirSync(dir).filter((f) => f.endsWith('.capture.json'))) {
      const golden = capture.replace('.capture.json', '.golden.json')
      expect(existsSync(join(dir, golden)), `missing golden for ${store.id}/${capture}`).toBe(true)
    }
  })
})
