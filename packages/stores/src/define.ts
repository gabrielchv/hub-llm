import type { ParseResult, RawCapture, Verdict } from '@hub/schema'
import { detectChallenge, detectSession } from './challenge.js'
import { computeVerdict, normalizeRecords } from './normalize.js'
import type { StoreAdapter } from './types.js'

/** Identity function that pins the adapter type. Keeps every store file honest. */
export function defineStore(adapter: StoreAdapter): StoreAdapter {
  if (adapter.session === 'required' && !adapter.loggedInMarker) {
    throw new Error(
      `store ${adapter.id}: session is 'required' so loggedInMarker must be declared, ` +
        `otherwise an expired session is indistinguishable from a layout change`,
    )
  }
  if (adapter.read.length === 0) {
    throw new Error(`store ${adapter.id}: at least one reader is required`)
  }
  if (adapter.transport.length === 0) {
    throw new Error(`store ${adapter.id}: at least one transport is required`)
  }
  return adapter
}

/**
 * Run a store's declared readers over a capture and return products plus a verdict.
 *
 * Pure: no browser, no network, no clock, no randomness. That is what lets the same
 * function serve the live worker, the fixture tests, and the offline repair agent.
 *
 * Readers are tried in declared order and the first `ok` wins. When none reach `ok`,
 * the best attempt is returned along with every reader's diagnostics — so a red store
 * always carries evidence of what was tried and what it saw.
 */
export function readCapture(store: StoreAdapter, capture: RawCapture): ParseResult {
  const diagnostics: string[] = []

  const challenge = detectChallenge(capture)
  if (challenge.blocked) {
    return {
      products: [],
      verdict: {
        status: 'broken',
        reason: challenge.reason,
        detail: challenge.detail,
        resultCount: 0,
        nullRates: {},
      },
      diagnostics: [`challenge check: ${challenge.detail ?? 'blocked'}`],
    }
  }

  if (store.session === 'required' && capture.html !== null) {
    const authed = detectSession(capture.html, store.loggedInMarker)
    if (authed === false) {
      return {
        products: [],
        verdict: {
          status: 'broken',
          reason: 'session_expired',
          detail: `logged-in marker ${store.loggedInMarker} absent`,
          resultCount: 0,
          nullRates: {},
        },
        diagnostics: ['session marker missing'],
      }
    }
  }

  let best: ParseResult | null = null

  for (const reader of store.read) {
    const output = reader.run({ capture, store })
    diagnostics.push(`${reader.describe}: ${output.diagnostics.join('; ')}`)

    const { products, nullRates, rejected } = normalizeRecords(output.records, {
      capture,
      strategy: output.strategy,
      required: store.expect.required,
      rejectTitle: store.rejectTitle,
    })
    if (rejected > 0) diagnostics.push(`${reader.describe}: rejected ${rejected} by title rule`)
    const verdict = computeVerdict({
      resultCount: products.length,
      nullRates,
      expect: store.expect,
      products,
      query: capture.query,
      located: output.located,
      emptyMarkerSeen:
        store.emptyMarker !== undefined && capture.html !== null
          ? store.emptyMarker.test(capture.html)
          : false,
    })

    const attempt: ParseResult = { products, verdict, diagnostics: [...diagnostics] }
    if (verdict.status === 'ok') return attempt
    if (best === null || better(verdict, best.verdict)) best = attempt
  }

  return best ?? {
    products: [],
    verdict: {
      status: 'broken',
      reason: 'parse_error',
      detail: 'no reader produced output',
      resultCount: 0,
      nullRates: {},
    },
    diagnostics,
  }
}

const RANK = { ok: 2, degraded: 1, broken: 0 } as const

function better(a: Verdict, b: Verdict): boolean {
  if (RANK[a.status] !== RANK[b.status]) return RANK[a.status] > RANK[b.status]
  return a.resultCount > b.resultCount
}
