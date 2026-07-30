import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { rawCaptureSchema } from '@hub/schema'
import { getStore, readCapture } from '@hub/stores'

/**
 * Layer 1: replay every committed capture through its store's readers and compare
 * against the golden.
 *
 * Because readers are pure this is exact, offline, and fast — no network, no browser,
 * no clock. A parser change that quietly stops filling `seller` shows up here as a
 * diff rather than as a field that is mysteriously empty in the UI weeks later.
 */

const FIXTURES_ROOT = new URL('../../../fixtures/', import.meta.url).pathname

interface Fixture {
  storeId: string
  name: string
  captureFile: string
  goldenFile: string
}

function discover(): Fixture[] {
  if (!existsSync(FIXTURES_ROOT)) return []
  const out: Fixture[] = []
  for (const storeId of readdirSync(FIXTURES_ROOT)) {
    const dir = join(FIXTURES_ROOT, storeId)
    let files: string[]
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    for (const file of files.filter((f) => f.endsWith('.capture.json'))) {
      const name = file.replace(/\.capture\.json$/, '')
      out.push({
        storeId,
        name,
        captureFile: join(dir, file),
        goldenFile: join(dir, `${name}.golden.json`),
      })
    }
  }
  return out.sort((a, b) => `${a.storeId}/${a.name}`.localeCompare(`${b.storeId}/${b.name}`))
}

const fixtures = discover()

describe('fixture goldens', () => {
  it('has at least one committed fixture', () => {
    expect(fixtures.length).toBeGreaterThan(0)
  })
})

describe.each(fixtures.map((f) => [`${f.storeId}/${f.name}`, f] as const))(
  'replay %s',
  (_label, fixture) => {
    const store = getStore(fixture.storeId)
    const capture = rawCaptureSchema.parse(JSON.parse(readFileSync(fixture.captureFile, 'utf8')))
    const golden = JSON.parse(readFileSync(fixture.goldenFile, 'utf8')) as {
      verdict: { status: string; reason: string | null }
      productCount: number
      sample: Array<Record<string, unknown>>
    }

    it('has an adapter in the registry', () => {
      expect(store, `no adapter for ${fixture.storeId}`).toBeDefined()
    })

    if (store === undefined) return

    const parse = readCapture(store, capture)

    it('reproduces the golden verdict', () => {
      expect(parse.verdict.status).toBe(golden.verdict.status)
      expect(parse.verdict.reason).toBe(golden.verdict.reason)
    })

    it('reproduces the golden product count', () => {
      expect(parse.products.length).toBe(golden.productCount)
    })

    it('reproduces the golden sample field for field', () => {
      expect(parse.products.slice(0, golden.sample.length)).toEqual(golden.sample)
    })

    it('is deterministic across repeated reads', () => {
      const again = readCapture(store, capture)
      expect(again.products).toEqual(parse.products)
      expect(again.verdict).toEqual(parse.verdict)
    })

    it('produces products that answer the captured query', () => {
      if (capture.query === '' || store.expect.minQueryRelevance === 0) return
      expect(parse.verdict.reason).not.toBe('irrelevant_results')
    })

    it('carries no obvious account identifiers into the committed capture', () => {
      const text = capture.html ?? JSON.stringify(capture.json ?? {})
      expect(text).not.toMatch(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/)
      expect(text).not.toMatch(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}\b/)
    })
  },
)
