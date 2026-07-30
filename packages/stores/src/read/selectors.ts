import * as cheerio from 'cheerio'
import type { Reader, RawRecord, ReadContext } from '../types.js'
import type { Condition } from '@hub/schema'

export interface FieldSpec {
  /** CSS selector relative to the card. Omit to read the card element itself. */
  css?: string
  /** Attribute to read. Omit for text content. */
  attr?: string
  /**
   * Second selector whose text is appended after a comma. Mercado Livre and
   * others split reais and centavos into separate elements, so
   * "1.299" + "90" must become "1.299,90" before parseBrl sees it.
   */
  centsCss?: string
  /** Keep only the first capture group of this pattern. */
  regex?: RegExp
  /** Try these in order; first non-empty wins. Layout A/B on the same store. */
  any?: FieldSpec[]
}

export interface SelectorsConfig {
  /** Repeating card element. Comma-separated alternatives are allowed. */
  card: string
  /** Optional container to scope cards to, keeping carousels and ads out. */
  container?: string
  fields: {
    title: FieldSpec
    price: FieldSpec
    url: FieldSpec
    originalPrice?: FieldSpec
    shipping?: FieldSpec
    image?: FieldSpec
    seller?: FieldSpec
    rating?: FieldSpec
    reviewsCount?: FieldSpec
  }
  /** Text that marks a used listing, e.g. "usado". */
  usedMarker?: RegExp
  /** Condition every listing on this store has, when the catalogue is uniform. */
  fixedCondition?: Condition
  /** Text that marks free shipping, e.g. /frete gr[áa]tis/i. */
  freeShippingMarker?: RegExp
  /** Skip cards whose text matches (sponsored placements, category tiles). */
  skipMarker?: RegExp
  /**
   * Rewrite the extracted href into a stable listing URL.
   *
   * Needed where a store links through a click tracker. Mercado Livre serves
   * `click1.mercadolivre.com.br/mclics/clicks/external/...` for promoted results, which
   * carries no stable product identity — two different products can differ only inside
   * an opaque signed blob, so canonical-URL dedupe and price history would both be
   * wrong. Returning null drops the record rather than storing a URL that cannot be
   * trusted as an identity.
   */
  urlTransform?: (href: string) => string | null
}

/**
 * DOM selector reading. The most fragile strategy, which is exactly why the verdict
 * mechanism exists: when a store rewrites its markup this returns too few records
 * and the store goes red instead of quietly reporting an empty market.
 */
export function selectors(config: SelectorsConfig): Reader {
  return {
    strategy: 'selectors',
    describe: `selectors(card=${config.card})`,
    run(ctx: ReadContext): {
      records: RawRecord[]
      strategy: 'selectors'
      diagnostics: string[]
      located: boolean
    } {
      const diagnostics: string[] = []
      const html = ctx.capture.html
      if (html === null || html === '') {
        return {
          records: [],
          strategy: 'selectors',
          diagnostics: ['no html in capture'],
          located: false,
        }
      }

      const $ = cheerio.load(html)
      const scope = config.container ? $(config.container) : $.root()
      const containerFound = config.container === undefined ? false : scope.length > 0
      if (config.container && scope.length === 0) {
        diagnostics.push(`container not found: ${config.container}`)
      }

      const cards = scope.find(config.card)
      diagnostics.push(`${cards.length} cards matched ${config.card}`)

      const records: RawRecord[] = []
      cards.each((_i, el) => {
        const card = $(el)
        const cardText = card.text()

        if (config.skipMarker && config.skipMarker.test(cardText)) return

        const title = pick($, card, config.fields.title)
        const price = pick($, card, config.fields.price)
        const rawUrl = pick($, card, config.fields.url)
        const url =
          rawUrl === null ? null : config.urlTransform ? config.urlTransform(rawUrl) : rawUrl

        // Category tiles and banners match the card selector but carry no price.
        if (title === null && price === null) return

        let condition: Condition | null = config.fixedCondition ?? null
        if (condition === null && config.usedMarker) {
          condition = config.usedMarker.test(cardText) ? 'used' : 'new'
        }

        const freeShipping = config.freeShippingMarker
          ? config.freeShippingMarker.test(cardText) || null
          : null

        records.push({
          title,
          price,
          url,
          originalPrice: opt($, card, config.fields.originalPrice),
          shipping: opt($, card, config.fields.shipping),
          image: opt($, card, config.fields.image),
          seller: opt($, card, config.fields.seller),
          rating: opt($, card, config.fields.rating),
          reviewsCount: opt($, card, config.fields.reviewsCount),
          freeShipping,
          condition,
        })
      })

      // With a declared container present, an empty grid is a real "no matches" answer.
      // Without one there is no positive evidence, so zero cards stays a parse failure.
      return { records, strategy: 'selectors', diagnostics, located: containerFound }
    },
  }
}

/** Cheerio's element generic differs across its own APIs; one alias keeps this readable. */
type Card = cheerio.Cheerio<never> | ReturnType<cheerio.CheerioAPI>

function opt($: cheerio.CheerioAPI, card: Card, spec: FieldSpec | undefined): string | null {
  return spec === undefined ? null : pick($, card, spec)
}

function pick($: cheerio.CheerioAPI, card: Card, spec: FieldSpec): string | null {
  if (spec.any) {
    for (const alt of spec.any) {
      const value = pick($, card, alt)
      if (value !== null) return value
    }
    return null
  }

  const target = spec.css ? card.find(spec.css).first() : card
  if (target.length === 0) return null

  let value: string | null
  if (spec.attr) {
    value = target.attr(spec.attr) ?? null
  } else {
    value = target.text()
  }
  if (value === null) return null

  value = value.replace(/\s+/g, ' ').trim()
  if (value === '') return null

  if (spec.centsCss) {
    const cents = card.find(spec.centsCss).first().text().replace(/\s+/g, ' ').trim()
    if (cents !== '' && /^\d{1,2}$/.test(cents)) value = `${value},${cents}`
  }

  if (spec.regex) {
    const m = value.match(spec.regex)
    if (!m) return null
    value = (m[1] ?? m[0]).trim()
    if (value === '') return null
  }

  return value
}
