import { isUnitPricedTitle, normalizeTitle, specTokens, type Product } from '@hub/schema'

/**
 * Cross-store matching and ranking.
 *
 * Deterministic first, agent second. Canonical URL and manufacturer part number settle
 * most pairs for free; only genuinely ambiguous clusters are worth asking a model about,
 * and those decisions get cached so the same pair is never judged twice.
 */

export type MatchBasis = 'canonical_url' | 'model_code' | 'title' | 'agent' | 'none'

export interface MatchDecision {
  same: boolean
  basis: MatchBasis
  confidence: number
  reason: string
}

/** Products grouped as one physical product across stores. */
export interface ProductGroup {
  key: string
  basis: MatchBasis
  products: Product[]
  /** Cheapest total landed cost in the group, when any is known. */
  bestTotalBrl: number | null
  /** True when at least one member has unknown shipping. */
  shippingUnknown: boolean
}

/**
 * Total landed cost: item plus shipping.
 *
 * Returns null when shipping is unknown rather than treating it as zero. A store that
 * hides freight until checkout would otherwise always appear cheapest, which is exactly
 * the mistake this whole project exists to avoid.
 */
export function totalLandedBrl(product: Product): number | null {
  if (product.shippingBrl === null) return null
  return Math.round((product.priceBrl + product.shippingBrl) * 100) / 100
}

/** Sort key: known totals first and cheapest, then item price for unknown shipping. */
export function compareByTotal(a: Product, b: Product): number {
  const ta = totalLandedBrl(a)
  const tb = totalLandedBrl(b)
  if (ta !== null && tb !== null) return ta - tb
  if (ta !== null) return -1
  if (tb !== null) return 1
  return a.priceBrl - b.priceBrl
}

const STOPWORDS = new Set([
  'de',
  'da',
  'do',
  'para',
  'com',
  'sem',
  'the',
  'and',
  'tenis',
  'tênis',
  'masculino',
  'feminino',
  'unissex',
  'original',
  'novo',
])

/** Meaningful tokens of a title, for the fuzzy fallback. */
export function significantTokens(title: string): string[] {
  return normalizeTitle(title)
    .split(' ')
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
}

/** Jaccard similarity over significant title tokens. */
export function titleSimilarity(a: string, b: string): number {
  const left = new Set(significantTokens(a))
  const right = new Set(significantTokens(b))
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const t of left) if (right.has(t)) shared += 1
  return shared / (left.size + right.size - shared)
}

const SIMILAR_ENOUGH = 0.6
const PRICE_TOLERANCE = 0.35

/**
 * Decide whether two listings are the same physical product, without a model.
 *
 * `same: false` with basis 'none' means "not decided cheaply", which is the signal for
 * the strategist agent to look at it — not a claim that the products differ.
 */
export function decideMatch(a: Product, b: Product): MatchDecision {
  if (a.canonicalUrl === b.canonicalUrl) {
    return { same: true, basis: 'canonical_url', confidence: 1, reason: 'same listing URL' }
  }

  if (a.modelCode !== null && b.modelCode !== null) {
    const same = a.modelCode === b.modelCode
    return {
      same,
      basis: 'model_code',
      confidence: same ? 0.98 : 0.9,
      reason: same
        ? `same part number ${a.modelCode}`
        : `different part numbers ${a.modelCode} vs ${b.modelCode}`,
    }
  }

  const similarity = titleSimilarity(a.title, b.title)
  const priceGap =
    Math.abs(a.priceBrl - b.priceBrl) / Math.max(a.priceBrl, b.priceBrl, 1)

  if (similarity >= SIMILAR_ENOUGH && priceGap <= PRICE_TOLERANCE) {
    return {
      same: true,
      basis: 'title',
      confidence: Math.min(0.9, similarity),
      reason: `titles ${Math.round(similarity * 100)}% alike, prices within ${Math.round(priceGap * 100)}%`,
    }
  }

  return {
    same: false,
    basis: 'none',
    confidence: 0,
    reason: `titles ${Math.round(similarity * 100)}% alike, price gap ${Math.round(priceGap * 100)}% — needs judgement`,
  }
}

/**
 * Group listings across stores into physical products.
 *
 * Grouping is by part number when available and by canonical URL otherwise, with a
 * title pass to merge the remainder. Deliberately conservative: wrongly merging two
 * different products is worse than showing them separately, because a merged group
 * reports the cheaper price for the wrong item.
 */
export function groupProducts(products: Product[]): ProductGroup[] {
  const groups: ProductGroup[] = []
  const byModel = new Map<string, ProductGroup>()

  for (const product of products) {
    if (product.modelCode !== null) {
      const existing = byModel.get(product.modelCode)
      if (existing !== undefined) {
        existing.products.push(product)
        continue
      }
      const group: ProductGroup = {
        key: `model:${product.modelCode}`,
        basis: 'model_code',
        products: [product],
        bestTotalBrl: null,
        shippingUnknown: false,
      }
      byModel.set(product.modelCode, group)
      groups.push(group)
      continue
    }

    // No part number: try to merge into an existing title-compatible group from a
    // different store, otherwise stand alone.
    const candidate = groups.find(
      (g) =>
        g.basis !== 'model_code' &&
        g.products.every((p) => p.storeId !== product.storeId) &&
        g.products.some((p) => decideMatch(p, product).same),
    )
    if (candidate !== undefined) {
      candidate.products.push(product)
      continue
    }
    groups.push({
      key: `url:${product.canonicalUrl}`,
      basis: 'canonical_url',
      products: [product],
      bestTotalBrl: null,
      shippingUnknown: false,
    })
  }

  for (const group of groups) {
    group.products.sort(compareByTotal)
    const totals = group.products.map(totalLandedBrl).filter((t): t is number => t !== null)
    group.bestTotalBrl = totals.length > 0 ? Math.min(...totals) : null
    group.shippingUnknown = group.products.some((p) => p.shippingBrl === null)
  }

  groups.sort((a, b) => {
    const aa = a.bestTotalBrl ?? a.products[0]?.priceBrl ?? Number.POSITIVE_INFINITY
    const bb = b.bestTotalBrl ?? b.products[0]?.priceBrl ?? Number.POSITIVE_INFINITY
    return aa - bb
  })

  return groups
}

/**
 * Drop listings that answer a different question than the one asked.
 *
 * Stores pad thin results with whatever their own search engine liked: asking Americanas
 * for "tenis vans" returns table-tennis kits, a VANS gift card and Hot Wheels finger
 * skateboards — all correctly parsed, all genuinely in its results gallery, none of them
 * the thing anyone searched for. Keeping them is faithful to the store and useless to the
 * shopper, so they are hidden from results while remaining stored.
 *
 * Lenient on words, strict on measurements. A listing survives if it shares any meaningful
 * word with the query, so "Tênis Vans Old Skool" survives a search for "vans half cab" and
 * only wholly unrelated items are removed. But a measurement in the query — "kettlebell
 * 32kg" — is the entire question: every listing must carry it. Word overlap alone answered
 * that query with 4 kg, 6 kg and 8 kg kettlebells, each one a correct parse of a product
 * nobody asked for, and being lenient about the number is what let them through.
 *
 * Unit-priced classifieds are dropped outright. "Kettlebell pintado R$ 12 o KG" is a rate,
 * not a price; sorted cheapest-first it takes the top of the page.
 *
 * If a rule would empty the list it is abandoned — showing a weak answer beats showing
 * none. The two rules relax independently, so a bad spec match cannot resurrect the
 * unit-priced ads.
 */
export function filterByQuery<T extends { title: string }>(
  items: T[],
  query: string,
): { kept: T[]; hidden: number } {
  if (items.length === 0) return { kept: items, hidden: 0 }

  const priced = items.filter((item) => !isUnitPricedTitle(item.title))
  const afterPrice = priced.length === 0 ? items : priced

  const tokens = significantTokens(query)
  const specs = specTokens(query)
  if (tokens.length === 0 && specs.length === 0) {
    return { kept: afterPrice, hidden: items.length - afterPrice.length }
  }

  const kept = afterPrice.filter((item) => {
    // Every spec in the query must appear, whatever the listing spells it like.
    if (specs.length > 0) {
      const itemSpecs = new Set(specTokens(item.title))
      if (!specs.every((s) => itemSpecs.has(s))) return false
    }
    if (tokens.length === 0) return true
    const title = normalizeTitle(item.title)
    return tokens.some((token) => title.includes(token))
  })

  if (kept.length === 0) return { kept: afterPrice, hidden: items.length - afterPrice.length }
  return { kept, hidden: items.length - kept.length }
}

/** Pairs the deterministic rules could not settle — the agent's work queue. */
export function ambiguousPairs(products: Product[], limit = 20): Array<[Product, Product, MatchDecision]> {
  const out: Array<[Product, Product, MatchDecision]> = []
  for (let i = 0; i < products.length && out.length < limit; i += 1) {
    for (let j = i + 1; j < products.length && out.length < limit; j += 1) {
      const a = products[i]
      const b = products[j]
      if (a === undefined || b === undefined) continue
      if (a.storeId === b.storeId) continue
      const decision = decideMatch(a, b)
      if (decision.basis === 'none') {
        const similarity = titleSimilarity(a.title, b.title)
        // Only pairs that are plausibly the same are worth a model's attention.
        if (similarity >= 0.35) out.push([a, b, decision])
      }
    }
  }
  return out
}
