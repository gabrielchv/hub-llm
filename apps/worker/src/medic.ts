import { readFile } from 'node:fs/promises'
import { getStore } from '@hub/stores'
import { rawCaptureSchema, type BrokenReason } from '@hub/schema'
import { readCapture } from '@hub/stores'
import { runAgent, storeMedic, type SqlPort } from '@hub/agents'
import { Llm } from '@hub/llm'

/**
 * The repair path: diagnose a red store from the capture that failed, and leave a
 * proposal in the inbox for a human to accept.
 *
 * Nothing here writes code to disk or changes an adapter. The agent's output is a
 * diagnosis plus a suggested change, and the store stays red until someone reviews it.
 * That is the whole point of "LLM heals offline, reviewable, version-controlled": an
 * automatic patch that passes a null-rate check can still be quietly wrong.
 */

export interface MedicDeps {
  sql: SqlPort
  llm?: Llm
}

export interface MedicResult {
  storeId: string
  diagnosed: boolean
  reason: BrokenReason
  summary: string
}

/**
 * Reasons that are not the adapter's fault. Dispatching a repair for these wastes tokens
 * and, worse, invites a patch that "fixes" a parser which was working — the failure mode
 * that made the previous stack untrustworthy.
 */
const NOT_A_CODE_PROBLEM: BrokenReason[] = [
  'challenge',
  'blocked',
  'no_session',
  'session_expired',
  'timeout',
  'http_error',
]

export async function diagnoseStore(
  deps: MedicDeps,
  args: { storeId: string; capturePath: string; reason: BrokenReason },
): Promise<MedicResult> {
  const store = getStore(args.storeId)
  if (store === undefined) {
    return {
      storeId: args.storeId,
      diagnosed: false,
      reason: args.reason,
      summary: `no adapter for ${args.storeId}; nothing to diagnose`,
    }
  }

  if (NOT_A_CODE_PROBLEM.includes(args.reason)) {
    const summary =
      args.reason === 'no_session' || args.reason === 'session_expired'
        ? `${store.label} needs its login reseeded: pnpm seed:login ${store.id}`
        : `${store.label} is being blocked or challenged. The adapter is fine; pacing has ` +
          `already backed off and it will be retried later.`
    deps.sql.run(
      `INSERT INTO alerts (type, store_id, title, body) VALUES ('store_broken', ?, ?, ?)`,
      store.id,
      `${store.label}: ${args.reason.replace('_', ' ')}`,
      summary,
    )
    return { storeId: store.id, diagnosed: false, reason: args.reason, summary }
  }

  const capture = rawCaptureSchema.parse(JSON.parse(await readFile(args.capturePath, 'utf8')))
  const parse = readCapture(store, capture)

  // Give the agent the evidence and the contract, not the whole page: a 2 MB capture
  // would crowd out the part that matters.
  const evidence = [
    `store: ${store.id} (${store.label})`,
    `declared readers: ${store.read.map((r) => r.describe).join(' then ')}`,
    `declared expectation: at least ${store.expect.minResults} results with ` +
      `${store.expect.required.join(', ')}`,
    `search url used: ${capture.url}`,
    `landed on: ${capture.finalUrl}`,
    `http status: ${capture.status}`,
    `query asked: ${capture.query}`,
    `verdict: ${parse.verdict.status} (${parse.verdict.reason ?? 'none'}) — ${parse.verdict.detail ?? ''}`,
    `reader diagnostics: ${parse.diagnostics.join(' | ')}`,
    '',
    'markup or json excerpt from the failed capture:',
    excerpt(capture.html, capture.json),
  ].join('\n')

  const run = await runAgent({
    agent: storeMedic,
    sql: deps.sql,
    llm: deps.llm,
    messages: [
      {
        role: 'user',
        content:
          `This store stopped returning usable results. Diagnose it from the evidence and, ` +
          `only if the products really are present in the capture, propose the smallest ` +
          `adapter change that would read them.\n\n${evidence}`,
      },
    ],
  })

  deps.sql.run(
    `INSERT INTO alerts (type, store_id, title, body, payload) VALUES ('medic_patch_ready', ?, ?, ?, ?)`,
    store.id,
    `${store.label}: repair proposal ready for review`,
    run.text.slice(0, 4000),
    JSON.stringify({
      reason: args.reason,
      capturePath: args.capturePath,
      stopReason: run.stopReason,
      model: run.model,
    }),
  )

  return {
    storeId: store.id,
    diagnosed: true,
    reason: args.reason,
    summary: run.text.slice(0, 400),
  }
}

/**
 * A bounded, useful slice of the capture.
 *
 * For JSON captures the top-level shape is what matters. For HTML, the region around the
 * first plausible product marker is far more informative than the first N bytes, which
 * are always head and script tags.
 */
function excerpt(html: string | null, json: unknown): string {
  if (json !== null && json !== undefined) {
    return JSON.stringify(json, null, 2).slice(0, 12_000)
  }
  if (html === null) return '(no body captured)'

  const markers = [/R\$\s?\d/, /data-testid="[^"]*(?:product|card|item)/i, /class="[^"]*product/i]
  for (const marker of markers) {
    const found = html.search(marker)
    if (found > 0) {
      return html.slice(Math.max(0, found - 2_000), found + 10_000)
    }
  }
  return html.slice(0, 12_000)
}
