import {
  canonicalUrl,
  extractModelCode,
  normalizeTitle,
  parseBrl,
  parseCount,
  parseRating,
  tidy,
  type Product,
  type RawCapture,
  type ReadStrategy,
  type Verdict,
} from '@hub/schema'
import type { RawRecord, StoreExpectation } from './types.js'

const DEFAULT_MAX_NULL_RATE = 0.2
/**
 * Default relevance floor, deliberately very low.
 *
 * Calibrated against live data rather than intuition. A first attempt at 0.3 marked
 * Amazon BR broken for "vans half cab": it returned 16 valid listings of which only 5
 * mentioned the query at all, because it pads thin stock with substitute skate shoes.
 * That is poor stock, not a broken store, and failing it would have been a false alarm.
 *
 * This gate exists only to catch a store answering a *different question* — a search
 * URL that redirected to a homepage or a promotions endpoint, which scores 0. The
 * stronger, threshold-free version of that check is the two-query distinctness test in
 * verify:stores, which compares result sets across unrelated queries.
 */
const DEFAULT_MIN_RELEVANCE = 0.05

export interface NormalizeResult {
  products: Product[]
  /** Fraction of raw records missing each required field. */
  nullRates: Record<string, number>
  dropped: number
  /** Records discarded by the store's rejectTitle rule, e.g. sponsored placements. */
  rejected: number
}

/**
 * Raw records to validated products. parseBrl is applied here and only here, so a
 * price can never reach the database without passing the single authority — even
 * when a reader already produced a number.
 */
export function normalizeRecords(
  records: RawRecord[],
  opts: {
    capture: RawCapture
    strategy: ReadStrategy
    required: Array<keyof Product>
    /** Titles to drop outright, e.g. sponsored placements. */
    rejectTitle?: RegExp
  },
): NormalizeResult {
  const { capture, strategy, required } = opts
  const base = capture.finalUrl || capture.url
  const products: Product[] = []
  const missing: Record<string, number> = {}
  for (const field of required) missing[field] = 0

  let rejected = 0
  for (const rec of records) {
    const title = tidy(rec.title ?? null)
    if (title !== null && opts.rejectTitle?.test(title) === true) {
      rejected += 1
      continue
    }
    const priceBrl = parseBrl(rec.price)
    const url = tidy(rec.url ?? null)
    const absolute = url === null ? null : safeAbsolute(url, base)

    const candidate = {
      title,
      priceBrl,
      url: absolute,
    }

    for (const field of required) {
      const value = (candidate as Record<string, unknown>)[field]
      if (value === null || value === undefined || value === '') {
        missing[field] = (missing[field] ?? 0) + 1
      }
    }

    // A product without a title, a price, or a link is not a product.
    if (title === null || priceBrl === null || absolute === null) continue

    const shippingBrl = parseBrl(rec.shipping)
    const freeShipping =
      rec.freeShipping ?? (shippingBrl !== null && shippingBrl === 0 ? true : null)

    products.push({
      storeId: capture.storeId,
      title,
      priceBrl,
      originalPriceBrl: parseBrl(rec.originalPrice),
      shippingBrl: freeShipping === true ? 0 : shippingBrl,
      freeShipping,
      url: absolute,
      canonicalUrl: canonicalUrl(absolute),
      image: tidy(rec.image ?? null),
      seller: tidy(rec.seller ?? null),
      rating: parseRating(rec.rating),
      reviewsCount: parseCount(rec.reviewsCount),
      inStock: rec.inStock ?? null,
      condition: rec.condition ?? 'unknown',
      modelCode: extractModelCode(title),
      sourceStrategy: strategy,
      capturedAt: capture.capturedAt,
    })
  }

  const deduped = dedupeByCanonicalUrl(products)
  const total = Math.max(records.length, 1)
  const nullRates: Record<string, number> = {}
  for (const field of required) {
    nullRates[field] = round3((missing[field] ?? 0) / total)
  }

  return {
    products: deduped,
    nullRates,
    dropped: records.length - deduped.length,
    rejected,
  }
}

/** Same listing seen twice on a page (grid plus carousel) collapses to the cheapest. */
function dedupeByCanonicalUrl(products: Product[]): Product[] {
  const byUrl = new Map<string, Product>()
  for (const p of products) {
    const existing = byUrl.get(p.canonicalUrl)
    if (existing === undefined || p.priceBrl < existing.priceBrl) {
      byUrl.set(p.canonicalUrl, p)
    }
  }
  return [...byUrl.values()]
}

/**
 * Fraction of products whose title contains at least one meaningful query token.
 *
 * Guards against the failure a count check cannot see: a wrong search URL that
 * redirects to a homepage or a promotions endpoint returns a full, well-formed,
 * completely irrelevant product list. Observed live — a `?query=` URL on KaBuM!
 * silently redirected to the homepage and yielded 15 valid promo products, and the
 * store reported healthy while answering every query identically.
 */
export function queryRelevance(products: Product[], query: string): number {
  if (products.length === 0) return 0
  const tokens = normalizeTitle(query)
    .split(' ')
    .filter((t) => t.length >= 3)
  if (tokens.length === 0) return 1
  const hits = products.filter((p) => {
    const title = normalizeTitle(p.title)
    return tokens.some((t) => title.includes(t))
  }).length
  return round3(hits / products.length)
}

/**
 * Decide the verdict from what the reader actually produced. This is the fail-loud
 * mechanism: thin output is 'broken', not an empty market.
 */
export function computeVerdict(args: {
  resultCount: number
  nullRates: Record<string, number>
  expect: StoreExpectation
  /** Products and query, when available, enable the relevance gate. */
  products?: Product[]
  query?: string
  /**
   * The reader found where products live (JSON path resolved, results container present).
   * With that evidence, zero results is an answer — this store does not stock the thing —
   * rather than a broken parser. Without it, zero results is a failure.
   */
  located?: boolean
  /** The store's own "nothing found" text, if it declares one. */
  emptyMarkerSeen?: boolean
}): Verdict {
  const { resultCount, nullRates, expect } = args
  const maxNullRate = expect.maxNullRate ?? DEFAULT_MAX_NULL_RATE

  // An electronics shop asked for trainers is empty, not broken. Requires positive
  // evidence: the reader located its target, or the store said so in its own words.
  if (resultCount === 0 && (args.located === true || args.emptyMarkerSeen === true)) {
    return {
      status: 'ok',
      reason: null,
      detail: 'a loja não tem resultados para esta busca',
      resultCount: 0,
      nullRates,
    }
  }

  if (resultCount < expect.minResults) {
    return {
      status: 'broken',
      reason: 'layout_changed',
      detail: `${resultCount} usable results, expected at least ${expect.minResults}`,
      resultCount,
      nullRates,
    }
  }

  const minRelevance = expect.minQueryRelevance ?? DEFAULT_MIN_RELEVANCE
  if (minRelevance > 0 && args.products !== undefined && (args.query ?? '') !== '') {
    const relevance = queryRelevance(args.products, args.query as string)
    if (relevance < minRelevance) {
      return {
        status: 'broken',
        reason: 'irrelevant_results',
        detail:
          `${Math.round(relevance * 100)}% of ${resultCount} results match the query ` +
          `"${args.query}" (need ${Math.round(minRelevance * 100)}%) — ` +
          `the search URL may be redirecting or the wrong list is being read`,
        resultCount,
        nullRates,
      }
    }
  }

  const offenders = Object.entries(nullRates).filter(([, rate]) => rate > maxNullRate)
  if (offenders.length > 0) {
    const detail = offenders.map(([f, r]) => `${f} ${Math.round(r * 100)}% null`).join(', ')
    return { status: 'degraded', reason: null, detail, resultCount, nullRates }
  }

  return { status: 'ok', reason: null, detail: null, resultCount, nullRates }
}

function safeAbsolute(href: string, base: string): string | null {
  try {
    return new URL(href, base).toString()
  } catch {
    return null
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}
