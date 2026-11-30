/**
 * Pure text primitives shared by store adapters and cross-store matching.
 * Deterministic by construction: same input, same output, no locale surprises.
 */

/** Tracking and session parameters that must never affect product identity. */
const DROP_PARAMS = [
  /^utm_/i,
  /^gclid$/i,
  /^fbclid$/i,
  /^_gl$/i,
  /^ref$/i,
  /^reference$/i,
  /^tracking/i,
  /^pos$/i,
  /^wid$/i,
  /^sid$/i,
  /^session/i,
  /^aff/i,
  /^spm$/i,
  /^algo/i,
  /^pvid$/i,
  /^scm$/i,
]

/**
 * Stable identity for a listing URL: lowercase host, no tracking parameters,
 * no trailing slash, no fragment. Two URLs that differ only by tracking collapse
 * to one product instead of appearing as duplicate listings.
 */
export function canonicalUrl(input: string): string {
  let u: URL
  try {
    u = new URL(input)
  } catch {
    return input.trim().split('#')[0] ?? input.trim()
  }
  u.hash = ''
  u.host = u.host.toLowerCase()
  u.protocol = 'https:'
  const keep = new URLSearchParams()
  const params = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b))
  for (const [key, value] of params) {
    if (DROP_PARAMS.some((re) => re.test(key))) continue
    keep.append(key, value)
  }
  const query = keep.toString()
  let path = u.pathname
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return `${u.protocol}//${u.host}${path}${query ? `?${query}` : ''}`
}

/** Accent-stripped, punctuation-collapsed, lowercase. For fuzzy title comparison only. */
export function normalizeTitle(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/**
 * Unit aliases, mapped to one canonical spelling so "32kg", "32 Kg" and "32 quilos"
 * are the same spec. Only units that actually distinguish one product from another
 * belong here — a spec token is treated as *required* when matching, so a unit that
 * appears decoratively would wrongly hide good listings.
 */
const UNIT_ALIASES: Record<string, string> = {
  kg: 'kg', kgs: 'kg', quilo: 'kg', quilos: 'kg', kilo: 'kg', kilos: 'kg',
  g: 'g', gr: 'g', grama: 'g', gramas: 'g',
  mg: 'mg',
  ml: 'ml',
  l: 'l', lt: 'l', litro: 'l', litros: 'l',
  tb: 'tb', gb: 'gb', mb: 'mb',
  w: 'w', kw: 'kw', v: 'v', ah: 'ah', mah: 'mah',
  cm: 'cm', mm: 'mm', m: 'm', pol: 'pol', polegada: 'pol', polegadas: 'pol',
  lb: 'lb', lbs: 'lb',
}

/**
 * Measurements in a string, canonicalised to `<number><unit>`: "Kettlebell 32 Kg"
 * and "kettlebell 32kg" both yield `["32kg"]`.
 *
 * This exists because token-overlap matching cannot tell "kettlebell 32kg" from
 * "kettlebell 4kg" — both share the word that carries no information. The number is
 * the whole query. Decimals are normalised on the comma too ("1,5 l" -> "1.5l"), so a
 * pt-BR listing and a query written either way agree.
 */
export function specTokens(text: string): string[] {
  const flat = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    // Keep the decimal separator; everything else becomes a gap.
    .replace(/[^a-z0-9.,]+/g, ' ')

  const out = new Set<string>()
  // Number, optional space, unit word. The unit must end at a word boundary so
  // "32kg" matches but the "40" in a part number like "xt40a" does not.
  const re = /(\d+(?:[.,]\d+)?)\s*([a-z]+)\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(flat)) !== null) {
    const unit = UNIT_ALIASES[m[2] ?? '']
    if (unit === undefined) continue
    const amount = (m[1] ?? '').replace(',', '.').replace(/\.0+$/, '')
    out.add(`${amount}${unit}`)
  }
  return [...out]
}

/**
 * Does this title advertise a rate rather than the price of the item?
 *
 * OLX classifieds are full of "Kettlebell pintado R$ 12 o KG" and "itens fitness R$7
 * o quilo". The price element on those cards really does read R$ 12,00, so parseBrl
 * is right and the listing is still wrong: sorted by price they land at the top of
 * every result set, which is exactly where a wrong number does the most damage.
 */
export function isUnitPricedTitle(title: string): boolean {
  const flat = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
  return /(r\$\s*)?\d+(?:[.,]\d+)?\s*(o|por|a|\/)\s*(quilo|kilo|kg|unidade|metro|litro|pe(c|ç)a)\b/.test(
    flat,
  )
}

/**
 * Manufacturer part numbers look like VN0A38IPQA6, SM-A546E, XT2321-1 — a run
 * mixing letters and digits, at least 5 characters, not a pure measurement.
 * Used as the strongest deterministic cross-store match signal.
 */
export function extractModelCode(title: string): string | null {
  const candidates = title
    .toUpperCase()
    .split(/[\s,;()[\]{}/|]+/)
    .map((t) => t.replace(/^[-.]+|[-.]+$/g, ''))
    .filter((t) => t.length >= 5 && t.length <= 24)
    .filter((t) => /^[A-Z0-9][A-Z0-9-]*$/.test(t))
    .filter((t) => /[A-Z]/.test(t) && /\d/.test(t))
    // Reject sizes/capacities/measurements, which also mix letters and digits.
    .filter((t) => !/^\d+(GB|TB|MB|MM|CM|ML|KG|G|W|V|HZ|POL|IN)$/.test(t))
    .filter((t) => !/^(R\$|BRL)/.test(t))

  if (candidates.length === 0) return null
  // Prefer the longest candidate: part numbers are longer than incidental tokens.
  candidates.sort((a, b) => b.length - a.length)
  return candidates[0] ?? null
}

/** Compact whitespace of scraped text nodes. */
export function tidy(text: string | null | undefined): string | null {
  if (text === null || text === undefined) return null
  const t = text.replace(/\s+/g, ' ').trim()
  return t === '' ? null : t
}

/** Resolve a possibly-relative href against the page it was found on. */
export function absoluteUrl(href: string | null | undefined, base: string): string | null {
  if (!href) return null
  const trimmed = href.trim()
  if (trimmed === '' || trimmed.startsWith('javascript:') || trimmed.startsWith('#')) return null
  try {
    return new URL(trimmed, base).toString()
  } catch {
    return null
  }
}

/** First integer in a string ("1.234 avaliações" -> 1234). */
export function parseCount(text: unknown): number | null {
  if (typeof text === 'number') return Number.isFinite(text) ? Math.trunc(text) : null
  if (typeof text !== 'string') return null
  const digits = text.replace(/[^\d]/g, '')
  if (digits === '') return null
  const n = Number.parseInt(digits, 10)
  return Number.isFinite(n) ? n : null
}

/** Rating out of 5, accepting "4,5", "4.5 de 5", "90%". */
export function parseRating(text: unknown): number | null {
  if (typeof text === 'number') return clampRating(text)
  if (typeof text !== 'string') return null
  const pct = text.match(/(\d{1,3})\s*%/)
  if (pct?.[1]) return clampRating((Number.parseInt(pct[1], 10) / 100) * 5)
  const m = text.replace(',', '.').match(/\d+(\.\d+)?/)
  if (!m) return null
  return clampRating(Number.parseFloat(m[0]))
}

function clampRating(n: number): number | null {
  if (!Number.isFinite(n) || n < 0) return null
  return Math.min(5, Math.round(n * 10) / 10)
}

/**
 * Read a dotted path out of a parsed JSON blob. Supports `[n]` array indexes and a
 * `*` wildcard that matches any single key.
 *
 * The wildcard exists for real cache-keyed blobs: Centauro ships its results under
 * an SWR key that embeds the query itself —
 * `props.pageProps.fallback['#term:"tenis-vans",storeId:"",…'].products` — so
 * `props.pageProps.fallback.*.products` is the only way to declare it without
 * hard-coding a search term. It resolves to the first matching key whose remaining
 * path exists, keeping the read declared rather than heuristic.
 */
export function atPath(root: unknown, path: string): unknown {
  if (path === '') return root
  let cur: unknown = root
  const segments = path.split('.')
  for (let si = 0; si < segments.length; si += 1) {
    const rawSeg = segments[si] ?? ''
    if (rawSeg === '*') {
      if (cur === null || typeof cur !== 'object') return undefined
      const rest = segments.slice(si + 1).join('.')
      const values = Array.isArray(cur) ? cur : Object.values(cur as Record<string, unknown>)
      for (const value of values) {
        const found = rest === '' ? value : atPath(value, rest)
        if (found !== undefined) return found
      }
      return undefined
    }
    const m = rawSeg.match(/^([^[\]]*)((\[\d+\])*)$/)
    if (!m) return undefined
    const key = m[1] ?? ''
    if (key !== '') {
      if (cur === null || typeof cur !== 'object') return undefined
      cur = (cur as Record<string, unknown>)[key]
    }
    const idxPart = m[2] ?? ''
    for (const idxMatch of idxPart.matchAll(/\[(\d+)\]/g)) {
      if (!Array.isArray(cur)) return undefined
      cur = cur[Number.parseInt(idxMatch[1] ?? '0', 10)]
    }
  }
  return cur
}
