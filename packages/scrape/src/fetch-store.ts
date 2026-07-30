import type { ParseResult, RawCapture, Transport } from '@hub/schema'
import { detectChallenge, readCapture, type StoreAdapter } from '@hub/stores'
import type { BrowserPool } from './browser.js'
import { httpFetch } from './http.js'
import type { Pacer } from './pacing.js'

/**
 * Fetch one search page for one store, escalating transports only when the cheap one
 * fails, and returning the parse result alongside the capture that produced it.
 *
 * The capture is returned even on failure: it is the evidence a red store needs, and
 * the input the repair agent works from.
 */

export interface FetchStoreDeps {
  browser: BrowserPool
  pacer: Pacer
  /** Skip the wait, for tests. */
  noPacing?: boolean
}

export interface FetchStoreResult {
  capture: RawCapture
  parse: ParseResult
  transportUsed: Transport
  escalated: boolean
  attempts: Array<{ transport: Transport; status: number | null; verdict: string; detail?: string }>
  waitedMs: number
}

export async function fetchStorePage(
  store: StoreAdapter,
  args: { query: string; page: number },
  deps: FetchStoreDeps,
): Promise<FetchStoreResult> {
  const { browser, pacer } = deps
  const attempts: FetchStoreResult['attempts'] = []
  const pageUrl = store.search({ query: args.query, page: args.page })

  let waitedMs = 0
  if (deps.noPacing !== true) {
    waitedMs = await pacer.wait(store.id, store.initialHeat)
  }

  let last: { capture: RawCapture; parse: ParseResult; transport: Transport } | null = null

  for (const transport of store.transport) {
    const capture = await captureOnce(store, transport, pageUrl, args, browser)
    const parse = readCapture(store, capture)

    attempts.push({
      transport,
      status: capture.status,
      verdict: parse.verdict.status,
      detail: parse.verdict.detail ?? undefined,
    })

    // Feed the pacer what actually happened, so heat tracks evidence not guesses.
    const challenge = detectChallenge(capture)
    if (challenge.blocked) {
      pacer.recordPushback(store.id, challenge.reason === 'challenge' ? 'hard' : 'soft')
    } else if (parse.verdict.status === 'ok') {
      pacer.recordClean(store.id)
    }

    if (parse.verdict.status === 'ok') {
      return {
        capture,
        parse,
        transportUsed: transport,
        escalated: attempts.length > 1,
        attempts,
        waitedMs,
      }
    }

    last = { capture, parse, transport }

    // Escalate only when a later transport could plausibly do better: a blocked or
    // unrendered response. A parse error on fully rendered markup means the parser
    // is wrong, and retrying in a browser would just burn time.
    const worthEscalating =
      challenge.blocked ||
      parse.verdict.reason === 'layout_changed' ||
      parse.verdict.reason === 'http_error'
    if (!worthEscalating) break
  }

  const fallback = last ?? {
    capture: {
      storeId: store.id,
      query: args.query,
      url: pageUrl,
      finalUrl: pageUrl,
      status: null,
      transport: store.transport[0] ?? 'http',
      html: null,
      json: null,
      capturedAt: new Date().toISOString(),
    } as RawCapture,
    parse: {
      products: [],
      verdict: {
        status: 'broken' as const,
        reason: 'not_implemented' as const,
        detail: 'no transport attempted',
        resultCount: 0,
        nullRates: {},
      },
      diagnostics: [],
    },
    transport: store.transport[0] ?? ('http' as Transport),
  }

  return {
    capture: fallback.capture,
    parse: fallback.parse,
    transportUsed: fallback.transport,
    escalated: attempts.length > 1,
    attempts,
    waitedMs,
  }
}

async function captureOnce(
  store: StoreAdapter,
  transport: Transport,
  pageUrl: string,
  args: { query: string; page: number },
  browser: BrowserPool,
): Promise<RawCapture> {
  const apiRequest = store.api?.({ query: args.query, page: args.page })

  if (transport === 'http') {
    // A store whose API must be called from inside the page cannot use this path.
    if (apiRequest && apiRequest.fromPage !== true) {
      const cookieHeader =
        store.session === 'never' ? '' : await browser.cookieHeaderFor(store.id)
      return httpFetch({
        storeId: store.id,
        query: args.query,
        url: apiRequest.url,
        request: apiRequest,
        cookieHeader,
        referer: pageUrl,
      })
    }
    if (apiRequest?.fromPage === true) {
      // Nothing useful to try over plain HTTP; report so the escalation is explicit.
      return {
        storeId: store.id,
        query: args.query,
        url: apiRequest.url,
        finalUrl: apiRequest.url,
        status: 599,
        transport: 'http',
        html: null,
        json: null,
        capturedAt: new Date().toISOString(),
      }
    }
    const cookieHeader =
      store.session === 'never' ? '' : await browser.cookieHeaderFor(store.id)
    return httpFetch({ storeId: store.id, query: args.query, url: pageUrl, cookieHeader })
  }

  if (apiRequest) return browser.captureApi(store, apiRequest, pageUrl, args.query)
  return browser.capturePage(store, pageUrl, { query: args.query })
}
