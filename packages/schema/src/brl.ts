/**
 * The only authority on price in this codebase.
 *
 * pt-BR convention: dot groups thousands, comma is the decimal separator
 * ("1.299,90" is one thousand two hundred ninety-nine reais and ninety centavos).
 * Every price, from every read strategy and every provider, passes through here
 * before it is stored. Nothing else is allowed to interpret a price string.
 */

/** Matches "12x de 49,90", "em 10x R$ 99", "3 x 45,00" — installment quotes, not prices. */
const INSTALLMENT = /\b\d{1,2}\s*x\b/i

/** Everything that is not a digit or a separator. */
const NOISE = /[^\d.,-]/g

/**
 * Parse a Brazilian price into a number of reais, or null when the input is not
 * a single unambiguous price.
 *
 * Returns null for installment quotes ("12x de 49,90"): the installment amount
 * is not the price, and silently returning 49.90 would understate a product by
 * an order of magnitude. Callers that want the total must compute it themselves.
 */
export function parseBrl(input: unknown): number | null {
  if (input === null || input === undefined) return null

  if (typeof input === 'number') {
    return Number.isFinite(input) && input > 0 ? round2(input) : null
  }

  if (typeof input !== 'string') return null

  const raw = input.trim()
  if (raw === '') return null
  if (INSTALLMENT.test(raw)) return null

  // Strip currency symbols, non-breaking spaces, thin spaces, letters.
  const cleaned = raw.replace(/ | /g, ' ').replace(NOISE, '')
  if (cleaned === '' || cleaned === '-') return null

  const negative = cleaned.startsWith('-')
  const digitsAndSeps = cleaned.replace(/-/g, '')
  if (!/\d/.test(digitsAndSeps)) return null

  const lastDot = digitsAndSeps.lastIndexOf('.')
  const lastComma = digitsAndSeps.lastIndexOf(',')

  let normalized: string

  if (lastDot >= 0 && lastComma >= 0) {
    // Both separators present: whichever comes last is the decimal separator.
    // Handles pt-BR "1.299,90" and en-US "1,299.90" without guessing a locale.
    const decimalAt = Math.max(lastDot, lastComma)
    const intPart = digitsAndSeps.slice(0, decimalAt).replace(/[.,]/g, '')
    const fracPart = digitsAndSeps.slice(decimalAt + 1).replace(/[.,]/g, '')
    normalized = `${intPart}.${fracPart}`
  } else if (lastComma >= 0) {
    normalized = splitSingleSeparator(digitsAndSeps, ',')
  } else if (lastDot >= 0) {
    normalized = splitSingleSeparator(digitsAndSeps, '.')
  } else {
    normalized = digitsAndSeps
  }

  const value = Number.parseFloat(normalized)
  if (!Number.isFinite(value)) return null
  const signed = negative ? -value : value
  return signed > 0 ? round2(signed) : null
}

/**
 * One separator kind present, so the reading is genuinely ambiguous and the rule
 * has to be fixed and documented rather than guessed per call:
 *
 *   exactly three trailing digits, or more than one separator -> thousands grouping
 *     "1.299" -> 1299, "1,299" -> 1299, "1.234.567" -> 1234567
 *   one or two trailing digits -> decimal
 *     "89,90" -> 89.90, "89.9" -> 89.9
 *
 * Consequence worth knowing: "10,004" reads as 10004, not 10.004. Three-decimal
 * prices do not occur in these marketplaces, while comma-grouped thousands do
 * (AliExpress and other en-US-formatted feeds), so grouping is the safer default.
 */
function splitSingleSeparator(s: string, sep: ',' | '.'): string {
  const parts = s.split(sep)
  const tail = parts[parts.length - 1] ?? ''
  const grouping = parts.length > 2 || tail.length === 3
  if (grouping) return parts.join('')
  return `${parts.slice(0, -1).join('')}.${tail}`
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** Format reais for display: R$ 1.299,90 */
export function formatBrl(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}
