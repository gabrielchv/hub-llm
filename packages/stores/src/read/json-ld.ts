import * as cheerio from 'cheerio'
import type { RawRecord, ReadContext, Reader } from '../types.js'

/**
 * schema.org Product nodes from JSON-LD. Standardised, so it needs no per-store
 * configuration — which makes it the natural declared fallback for stores whose
 * markup churns.
 */
export function jsonLd(): Reader {
  return {
    strategy: 'jsonLd',
    describe: 'jsonLd(schema.org Product)',
    run(ctx: ReadContext) {
      const diagnostics: string[] = []
      const html = ctx.capture.html
      if (html === null || html === '') {
        return {
          records: [],
          strategy: 'jsonLd' as const,
          diagnostics: ['no html in capture'],
          located: false,
        }
      }

      const $ = cheerio.load(html)
      const blocks = $('script[type="application/ld+json"]')
      diagnostics.push(`${blocks.length} ld+json blocks`)

      const nodes: Record<string, unknown>[] = []
      blocks.each((_i, el) => {
        const text = $(el).text().trim()
        if (text === '') return
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          diagnostics.push('skipped one unparseable ld+json block')
          return
        }
        collectNodes(parsed, nodes)
      })

      const products = nodes.filter(isProduct)
      diagnostics.push(`${products.length} Product nodes`)

      const records: RawRecord[] = products.map((node) => {
        const offer = firstOffer(node)
        return {
          title: str(node['name']),
          price: offer?.['price'] ?? offer?.['lowPrice'] ?? null,
          url: str(node['url']) ?? str(offer?.['url']),
          image: imageOf(node['image']),
          seller: str(asObject(offer?.['seller'])?.['name']),
          rating: asObject(node['aggregateRating'])?.['ratingValue'] ?? null,
          reviewsCount:
            asObject(node['aggregateRating'])?.['reviewCount'] ??
            asObject(node['aggregateRating'])?.['ratingCount'] ??
            null,
          inStock: availabilityOf(offer?.['availability']),
        }
      })

      return { records, strategy: 'jsonLd' as const, diagnostics, located: blocks.length > 0 }
    },
  }
}

/** JSON-LD nests: @graph arrays, ItemList.itemListElement, bare arrays. */
function collectNodes(value: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (depth > 6 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const v of value) collectNodes(v, out, depth + 1)
    return
  }
  const obj = value as Record<string, unknown>
  out.push(obj)
  for (const key of ['@graph', 'itemListElement', 'item', 'mainEntity']) {
    if (key in obj) collectNodes(obj[key], out, depth + 1)
  }
}

function isProduct(node: Record<string, unknown>): boolean {
  const t = node['@type']
  const types = Array.isArray(t) ? t : [t]
  return types.some((x) => typeof x === 'string' && /product/i.test(x))
}

function firstOffer(node: Record<string, unknown>): Record<string, unknown> | undefined {
  const offers = node['offers']
  if (Array.isArray(offers)) return asObject(offers[0])
  return asObject(offers)
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

function str(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  return null
}

function imageOf(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return str(v[0])
  return str(asObject(v)?.['url'])
}

function availabilityOf(v: unknown): boolean | null {
  const s = str(v)
  if (s === null) return null
  if (/InStock/i.test(s)) return true
  if (/OutOfStock|SoldOut|Discontinued/i.test(s)) return false
  return null
}
