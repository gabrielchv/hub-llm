import * as cheerio from 'cheerio'
import { atPath } from '@hub/schema'
import type { RawRecord, ReadContext, Reader } from '../types.js'

/** Where the JSON blob lives in the page. */
export type EmbeddedSource =
  | '__NEXT_DATA__'
  | 'runParams'
  | { scriptId: string }
  | { assignment: string }

export interface JsonFieldMap {
  title: string | string[]
  price: string | string[]
  url: string | string[]
  originalPrice?: string | string[]
  shipping?: string | string[]
  freeShipping?: string | string[]
  image?: string | string[]
  seller?: string | string[]
  rating?: string | string[]
  reviewsCount?: string | string[]
  inStock?: string | string[]
}

export interface EmbeddedJsonConfig {
  source: EmbeddedSource
  /** Declared path to the product array. Not a heuristic search. */
  at: string
  /** Field name to path within one product object. */
  map: JsonFieldMap
  /** Prefix relative URLs from the map with this origin. */
  urlPrefix?: string
  /**
   * Compose the listing URL from other fields, for stores that ship no link.
   * KaBuM! is one: its items carry `code` and `friendlyName` and no URL at all.
   * Takes precedence over `map.url`.
   */
  urlFrom?: (item: Record<string, unknown>) => string | null
  /** Drop entries for which this returns false (ads, category stubs). */
  keep?: (item: Record<string, unknown>) => boolean
}

/**
 * Read the product array a store already ships inside its own page.
 *
 * The path is declared, deliberately. The previous Python implementation walked the
 * whole blob looking for anything with a name-ish and price-ish key, which meant a
 * layout change silently started returning recommendation carousels, related-search
 * stubs, or nothing at all — with no way to tell which.
 */
export function embeddedJson(config: EmbeddedJsonConfig): Reader {
  return {
    strategy: 'embeddedJson',
    describe: `embeddedJson(${describeSource(config.source)} @ ${config.at})`,
    run(ctx: ReadContext) {
      const diagnostics: string[] = []
      const blob = extractBlob(ctx, config.source, diagnostics)
      if (blob === undefined) {
        return { records: [], strategy: 'embeddedJson' as const, diagnostics, located: false }
      }
      return mapJsonArray(blob, config, diagnostics, 'embeddedJson')
    },
  }
}

/**
 * Read the JSON the store's own search API returned. The transport already made the
 * call (from inside the logged-in page where the store's WAF requires it), so this
 * is the same mapping work over capture.json.
 */
export function apiJson(config: Omit<EmbeddedJsonConfig, 'source'>): Reader {
  return {
    strategy: 'apiReplay',
    describe: `apiJson(@ ${config.at})`,
    run(ctx: ReadContext) {
      const diagnostics: string[] = []
      const json = ctx.capture.json
      if (json === null || json === undefined) {
        diagnostics.push('no json in capture')
        return { records: [], strategy: 'apiReplay' as const, diagnostics, located: false }
      }
      return mapJsonArray(json, { ...config, source: '__NEXT_DATA__' }, diagnostics, 'apiReplay')
    },
  }
}

function mapJsonArray<S extends 'embeddedJson' | 'apiReplay'>(
  blob: unknown,
  config: EmbeddedJsonConfig,
  diagnostics: string[],
  strategy: S,
): { records: RawRecord[]; strategy: S; diagnostics: string[]; located: boolean } {
  const raw = atPath(blob, config.at)
  if (raw === undefined) {
    diagnostics.push(`path not found: ${config.at}`)
    return { records: [], strategy, diagnostics, located: false }
  }
  if (!Array.isArray(raw)) {
    diagnostics.push(`path ${config.at} is ${typeof raw}, expected array`)
    return { records: [], strategy, diagnostics, located: false }
  }

  diagnostics.push(`${raw.length} items at ${config.at}`)

  const records: RawRecord[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    if (config.keep && !config.keep(obj)) continue

    const composed = config.urlFrom?.(obj) ?? null
    const url = composed ?? firstString(obj, config.map.url)
    records.push({
      title: firstString(obj, config.map.title),
      price: first(obj, config.map.price),
      url: url === null ? null : withPrefix(url, config.urlPrefix),
      originalPrice: first(obj, config.map.originalPrice),
      shipping: first(obj, config.map.shipping),
      freeShipping: asBool(first(obj, config.map.freeShipping)),
      image: firstString(obj, config.map.image),
      seller: firstString(obj, config.map.seller),
      rating: first(obj, config.map.rating),
      reviewsCount: first(obj, config.map.reviewsCount),
      inStock: asBool(first(obj, config.map.inStock)),
    })
  }
  // The path resolved: whatever the array holds, the reader knows where to look.
  return { records, strategy, diagnostics, located: true }
}

function extractBlob(
  ctx: ReadContext,
  source: EmbeddedSource,
  diagnostics: string[],
): unknown | undefined {
  const html = ctx.capture.html
  if (html === null || html === '') {
    diagnostics.push('no html in capture')
    return undefined
  }

  if (source === '__NEXT_DATA__' || (typeof source === 'object' && 'scriptId' in source)) {
    const id = source === '__NEXT_DATA__' ? '__NEXT_DATA__' : source.scriptId
    const $ = cheerio.load(html)
    const text = $(`script#${id}`).first().text()
    if (text.trim() === '') {
      diagnostics.push(`script#${id} missing or empty`)
      return undefined
    }
    return parseJson(text, diagnostics, `script#${id}`)
  }

  const assignment = source === 'runParams' ? 'window.runParams' : source.assignment
  const blob = extractAssignment(html, assignment)
  if (blob === null) {
    diagnostics.push(`assignment not found: ${assignment}`)
    return undefined
  }
  return parseJson(blob, diagnostics, assignment)
}

/**
 * Pull the object literal out of `window.X = {...};` by brace matching.
 *
 * A regex cannot do this correctly — product titles contain braces and escaped
 * quotes, and the old `\{.*?\}` approach truncated the blob at the first inner brace.
 */
export function extractAssignment(html: string, assignment: string): string | null {
  const needle = html.indexOf(assignment)
  if (needle < 0) return null
  const eq = html.indexOf('=', needle + assignment.length)
  if (eq < 0) return null

  let i = eq + 1
  while (i < html.length && /\s/.test(html[i] ?? '')) i += 1
  const open = html[i]
  if (open !== '{' && open !== '[') return null
  const close = open === '{' ? '}' : ']'

  let depth = 0
  let inString = false
  let quote = ''
  let escaped = false

  for (let j = i; j < html.length; j += 1) {
    const ch = html[j] ?? ''
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      if (inString) escaped = true
      continue
    }
    if (inString) {
      if (ch === quote) inString = false
      continue
    }
    if (ch === '"' || ch === "'") {
      inString = true
      quote = ch
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return html.slice(i, j + 1)
    }
  }
  return null
}

function parseJson(text: string, diagnostics: string[], where: string): unknown | undefined {
  try {
    return JSON.parse(text)
  } catch (err) {
    diagnostics.push(`invalid JSON in ${where}: ${(err as Error).message}`)
    return undefined
  }
}

function first(obj: Record<string, unknown>, path: string | string[] | undefined): unknown {
  if (path === undefined) return null
  const paths = Array.isArray(path) ? path : [path]
  for (const p of paths) {
    const value = atPath(obj, p)
    if (value !== undefined && value !== null && value !== '') return value
  }
  return null
}

function firstString(
  obj: Record<string, unknown>,
  path: string | string[] | undefined,
): string | null {
  const value = first(obj, path)
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return null
}

function asBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  if (typeof value === 'number') return value > 0
  return null
}

function withPrefix(url: string, prefix: string | undefined): string {
  if (prefix === undefined) return url
  if (/^https?:\/\//i.test(url)) return url
  return `${prefix.replace(/\/$/, '')}/${url.replace(/^\//, '')}`
}

function describeSource(source: EmbeddedSource): string {
  if (typeof source === 'string') return source
  if ('scriptId' in source) return `script#${source.scriptId}`
  return source.assignment
}
