import type { RawCapture } from '@hub/schema'

/**
 * Captures become committed fixtures, so anything that identifies the account or
 * authenticates as it has to come out first. Product markup is left intact — the
 * fixture is worthless if scrubbing eats the data under test.
 */

const REDACTIONS: Array<[RegExp, string]> = [
  // Contact details belonging to the logged-in account.
  [/[\w.+-]+@[\w-]+\.[\w.-]{2,}/g, 'redacted@example.com'],
  // CPF / CNPJ.
  [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, '000.000.000-00'],
  [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, '00.000.000/0000-00'],
  // Brazilian phone numbers.
  [/\(\d{2}\)\s?9?\d{4}-\d{4}/g, '(11) 90000-0000'],
  // Bearer tokens and JWTs.
  [/\bBearer\s+[\w-]+\.[\w-]+\.[\w-]+/gi, 'Bearer redacted.redacted.redacted'],
  [/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}\b/g, 'redacted.jwt.token'],
  // Cookie and CSRF material that shows up inline in markup.
  [/("(?:csrf|xsrf|_token|authenticity_token|access_token|refresh_token)"\s*:\s*")[^"]{8,}"/gi, '$1redacted"'],
  [/(name="(?:_csrf|csrf_token|authenticity_token)"\s+value=")[^"]{8,}"/gi, '$1redacted"'],
  [/\bSet-Cookie:[^\n\r]*/gi, 'Set-Cookie: redacted'],
  // Session-ish long opaque values in query strings.
  [/([?&](?:sid|session|sessionid|token|auth)=)[^&"'\s]{8,}/gi, '$1redacted'],
]

export function scrubHtml(html: string): string {
  let out = html
  for (const [re, replacement] of REDACTIONS) out = out.replace(re, replacement)
  return out
}

function scrubJsonDeep(value: unknown, depth = 0): unknown {
  if (depth > 12) return value
  if (typeof value === 'string') return scrubHtml(value)
  if (Array.isArray(value)) return value.map((v) => scrubJsonDeep(v, depth + 1))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = /token|cookie|session|password|secret|authorization/i.test(k)
        ? 'redacted'
        : scrubJsonDeep(v, depth + 1)
    }
    return out
  }
  return value
}

export function scrubCapture(capture: RawCapture): RawCapture {
  return {
    ...capture,
    html: capture.html === null ? null : scrubHtml(capture.html),
    json: capture.json === null || capture.json === undefined ? null : scrubJsonDeep(capture.json),
  }
}
