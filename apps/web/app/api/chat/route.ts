import { NextResponse } from 'next/server'
import { z } from 'zod'
import { AGENTS, getAgent, runAgent } from '@hub/agents'
import { all, one, run } from '../../../lib/store'
import { runSearchAndWait } from '../../../lib/run-search'

/**
 * One agent turn.
 *
 * The agent reads stored results through its tools; it never scrapes. Live searching is
 * the worker's job, so a chat message cannot block on a multi-store crawl — the agent is
 * told to work from what is stored and to say when a search is needed.
 */

const bodySchema = z.object({
  agentId: z.string().default('search-strategist'),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(20_000),
      }),
    )
    .min(1)
    .max(40),
})

export async function POST(request: Request): Promise<NextResponse> {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid request', issues: parsed.error.issues.map((i) => i.message) },
      { status: 400 },
    )
  }

  const agent = getAgent(parsed.data.agentId)
  if (agent === undefined) {
    return NextResponse.json(
      { error: 'unknown agent', agents: AGENTS.map((a) => a.id) },
      { status: 400 },
    )
  }

  try {
    const result = await runAgent({
      agent,
      messages: parsed.data.messages,
      sql: { all, one, run },
      // Lets the agent actually search: enqueues store jobs and waits for the worker,
      // bounded so one slow store cannot hold the chat turn open.
      runSearch: (args) => runSearchAndWait({ ...args, timeoutMs: 100_000 }),
    })
    return NextResponse.json({
      agentId: result.agentId,
      text: result.text,
      activity: result.activity,
      stopReason: result.stopReason,
      model: result.model,
      usage: result.usage,
    })
  } catch (err) {
    // An agent failure must never be mistaken for a scraping failure.
    return NextResponse.json(
      {
        error: 'the agent could not complete this turn',
        detail: err instanceof Error ? err.message : String(err),
      },
      { status: 502 },
    )
  }
}

export async function GET(): Promise<NextResponse> {
  return NextResponse.json({
    agents: AGENTS.map((a) => ({ id: a.id, label: a.label, description: a.description })),
  })
}
