import type { BrokenReason, RawCapture } from '@hub/schema'

/**
 * Bot-wall and auth detection on a capture. Pure string work, so it is covered by
 * fixtures like everything else.
 *
 * This is what separates "the store blocked us" from "the layout changed" — the two
 * need completely different responses (back off vs. repair the parser), and the old
 * Python stack conflated both into an empty result list.
 */

/**
 * Markers specific to interstitial block pages.
 *
 * Deliberately narrow. A bare /captcha/ test looked reasonable and was wrong: a real
 * Centauro results page — 1 MB, 39 JSON-LD product blocks — carries a reCAPTCHA
 * script for its login form and was classified as blocked. Anything that appears on
 * healthy pages does not belong in this list.
 */
const CHALLENGE_MARKERS: RegExp[] = [
  /n[ãa]o (é|e) poss[íi]vel acessar (a|essa) p[áa]gina/i,
  /are you a (human|robot)\b/i,
  /verifique que (você|voce) (é|e) (um )?humano/i,
  /unusual traffic from your computer/i,
  /tr[áa]fego incomum/i,
  /\baccess denied\b/i,
  /\bacesso negado\b/i,
  /pardon our interruption/i,
  /px-captcha|_pxhd|perimeterx/i,
  /dd_?cookie|geo\.captcha-delivery\.com|interstitial\.captcha/i,
  /cf-challenge|cf_chl_opt|challenge-platform\/h\//i,
  /just a moment\.\.\./i,
  /enable javascript and cookies to continue/i,
  /we just need to make sure you're not a robot/i,
  /\brequest blocked\b/i,
  // Akamai Bot Manager: a 200 with a meta-refresh interstitial carrying a verify
  // token. Observed live on Amazon BR over plain HTTP, where it was otherwise
  // indistinguishable from a layout change — and would have sent the repair agent
  // after a parser that was working perfectly well.
  /bm-verify=/i,
  /_abck=|akam_|\/akam\//i,
]

/**
 * A tiny document containing a meta refresh is an interstitial, whatever it says.
 * Real result pages are large and do not bounce the browser onward.
 */
const META_REFRESH = /<meta[^>]+http-equiv=["']?refresh["']?[^>]*>/i
const TINY_PAGE_BYTES = 15_000

/**
 * A block page is a small standalone document. A large page that happens to match a
 * marker is almost certainly a real page whose scripts mention it, so the size gate
 * below keeps false positives out.
 */
const MAX_BLOCK_PAGE_BYTES = 60_000

/**
 * Where a store parks a blocked visitor. Checking the final URL catches challenges that
 * markup checks miss: Mercado Livre answers HTTP 200 with a 75 KB fully-styled page at
 * /captcha/wall, which contains none of the usual English or Portuguese block phrases
 * and would otherwise be read as a layout change.
 */
const BLOCK_PATHS: Array<[RegExp, BrokenReason]> = [
  [/\/captcha(\/|\b)/i, 'challenge'],
  [/\/challenge(\/|\b)/i, 'challenge'],
  [/\/(?:security|seguranca|seguridad)-?(?:check|wall)/i, 'challenge'],
  [/\/blocked(\/|\b)/i, 'blocked'],
  [/account-verification/i, 'session_expired'],
  [/\/login(\/|\?|$)/i, 'session_expired'],
  [/\/signin(\/|\?|$)/i, 'session_expired'],
]

const LOGIN_WALL_MARKERS: RegExp[] = [
  /fa(ç|c)a login para continuar/i,
  /entre na sua conta para continuar/i,
  /sign in to continue/i,
]

export interface ChallengeCheck {
  blocked: boolean
  reason: BrokenReason | null
  detail: string | null
}

/**
 * Inspect a capture for a bot wall. Only the first ~200 KB of markup is scanned:
 * these walls are served as small standalone pages, so a marker deep inside a real
 * 2 MB results page is far more likely to be product text than a block.
 */
export function detectChallenge(capture: RawCapture): ChallengeCheck {
  const status = capture.status

  // The landing URL is the strongest signal available and costs nothing to check.
  const landed = capture.finalUrl || capture.url
  for (const [re, reason] of BLOCK_PATHS) {
    if (re.test(landed)) {
      return { blocked: true, reason, detail: `redirected to ${redact(landed)}` }
    }
  }

  if (status === 401) return { blocked: true, reason: 'session_expired', detail: 'HTTP 401' }
  if (status === 403) return { blocked: true, reason: 'blocked', detail: 'HTTP 403' }
  if (status === 429) return { blocked: true, reason: 'blocked', detail: 'HTTP 429' }
  if (status !== null && status >= 500) {
    return { blocked: true, reason: 'http_error', detail: `HTTP ${status}` }
  }

  const html = capture.html
  if (html === null || html === '') {
    if (capture.json === null || capture.json === undefined) {
      return { blocked: true, reason: 'http_error', detail: 'empty response body' }
    }
    return { blocked: false, reason: null, detail: null }
  }

  // Only small documents are candidates: interstitials are tiny, real result pages
  // are hundreds of kilobytes and may legitimately mention any of these strings.
  if (html.length > MAX_BLOCK_PAGE_BYTES) {
    return { blocked: false, reason: null, detail: null }
  }

  const head = html.slice(0, MAX_BLOCK_PAGE_BYTES)

  for (const re of CHALLENGE_MARKERS) {
    if (re.test(head)) return { blocked: true, reason: 'challenge', detail: `matched ${re.source}` }
  }

  if (html.length < TINY_PAGE_BYTES && META_REFRESH.test(head)) {
    return {
      blocked: true,
      reason: 'challenge',
      detail: `interstitial: ${html.length} bytes with a meta refresh`,
    }
  }
  for (const re of LOGIN_WALL_MARKERS) {
    if (re.test(head)) {
      return { blocked: true, reason: 'session_expired', detail: `matched ${re.source}` }
    }
  }

  return { blocked: false, reason: null, detail: null }
}

/** Confirm an authenticated session by looking for the store's logged-in marker. */
export function detectSession(html: string | null, marker: string | undefined): boolean | null {
  if (!marker || html === null) return null
  // Marker is a CSS selector; a substring test on the distinctive part is enough
  // for a cheap pre-check, and the browser transport verifies it properly.
  const token = marker.replace(/^[.#[]/, '').replace(/[\]"'=].*$/, '')
  if (token.length < 3) return null
  return html.includes(token)
}

/** Keep query strings out of diagnostics: they can carry tokens. */
function redact(url: string): string {
  const cut = url.indexOf('?')
  return cut < 0 ? url : `${url.slice(0, cut)}?…`
}
