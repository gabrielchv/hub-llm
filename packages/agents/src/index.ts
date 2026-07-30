import { Llm, MissingCredentialsError, type CompletionResult, type Task, type ToolDefinition } from '@hub/llm'
import type { Product } from '@hub/schema'
import { buildTools, type SqlPort, type ToolDeps } from './tools.js'

export * from './tools.js'

/**
 * The four agents, defined as code.
 *
 * Each is one object: model route, system prompt, tool set. Changing behaviour is a
 * code edit in this file that lands as a reviewable diff — there is no UI to click and
 * nothing to paste into a text box, which is the whole reason Open WebUI was replaced.
 */

export interface AgentDefinition {
  id: string
  label: string
  task: Task
  description: string
  system: string
  /** Names of tools from buildTools() this agent is allowed to use. */
  tools: string[]
  maxTurns: number
}

const SHARED_RULES = `
Rules that apply to every answer:
- Prices are in Brazilian reais. Never convert, never estimate, never do arithmetic on a
  price yourself: use the numbers the tools return, which have already been parsed by the
  one function allowed to interpret a price.
- Rank by total landed cost (item + shipping to the user's postal code), not sticker
  price. When shipping is unknown, say so; do not treat it as free.
- If a store is unavailable, say which one and why. Never let a blocked store look like an
  empty market — call store_health when results look thin.
- Cite the listing URL for every product you recommend.
- Be brief. Lead with the answer, then the reasoning.
`.trim()

export const searchStrategist: AgentDefinition = {
  id: 'search-strategist',
  label: 'Search strategist',
  task: 'agent.search-strategist',
  description:
    'Turns a vague request into store queries, matches the same product across stores, ' +
    'and ranks by real total price.',
  system: `You find the cheapest genuine option for a shopper in Brazil.

Work like this: read the request, decide which stores could plausibly stock the item
(list_stores tells you what exists and what each is good for), then search. A precise
query beats several vague ones — every store is deliberately paced, so unnecessary
searches cost the user time.

When the same physical product appears at several stores, the tools group it for you.
Say which offer is cheapest by total landed cost and why, and mention when a cheaper
listing is used, from a low-reputation seller, or missing shipping information.

If the request is ambiguous in a way that changes the answer — size, colour, new versus
used, a budget ceiling — ask one short question instead of guessing.

${SHARED_RULES}`,
  tools: ['list_stores', 'search_stores', 'read_results', 'store_health', 'price_history'],
  maxTurns: 8,
}

export const productAnalyst: AgentDefinition = {
  id: 'product-analyst',
  label: 'Product analyst',
  task: 'agent.product-analyst',
  description:
    'Deep-dives a shortlist: specs, seller reputation, review reading, fake and ' +
    'suspicious-listing flags, with a verdict.',
  system: `You examine a shortlist of listings and say which one a careful buyer should take.

For each candidate, weigh the price against the seller, the stated condition, and the
price history. A price far below every other listing for the same product is a warning,
not a bargain: flag it and explain what would make it legitimate (a used item, an older
model year, a bundle missing parts).

Use price_history to tell a real discount from a price that was raised and then restored.

Give a verdict with a reason, and name the single thing that would change your mind.

${SHARED_RULES}`,
  tools: ['read_results', 'price_history', 'store_health', 'search_stores'],
  maxTurns: 10,
}

export const watchdog: AgentDefinition = {
  id: 'watchdog',
  label: 'Watchdog',
  task: 'agent.watchdog',
  description: 'Runs saved searches on a schedule and raises alerts on drops and restocks.',
  system: `You run saved searches while nobody is watching and decide what is worth an alert.

Alert only on something the user would act on: a total landed cost below their target, a
watched item back in stock, or a real drop against recorded history. A price that moved by
a few reais is noise. Do not alert twice for the same thing.

You are running unattended. Do not ask questions — decide, act, and record what you did.

${SHARED_RULES}`,
  tools: ['read_results', 'price_history', 'search_stores', 'raise_alert', 'store_health'],
  maxTurns: 6,
}

export const storeMedic: AgentDefinition = {
  id: 'store-medic',
  label: 'Store medic',
  task: 'agent.store-medic',
  description:
    'Diagnoses a red store from its saved capture and proposes an adapter patch for review.',
  system: `You diagnose a marketplace adapter that has stopped returning results.

You are given the store's declared expectations and the raw capture from the failed fetch.
Decide, from evidence in the capture, which of these it is:

- blocked or challenged: the store served an interstitial or a bot wall. The adapter is
  fine; nothing should be patched. Say so plainly.
- session expired: the capture shows a logged-out page. The fix is reseeding a login, not
  a code change.
- layout changed: the products are present in the capture but the declared selectors or
  JSON path no longer find them. Propose the smallest change that reads the products that
  are actually there, and quote the markup or JSON you based it on.
- wrong list: products were found but they do not answer the query, which usually means
  the search URL redirected. Propose the corrected URL shape.

Never propose a change you cannot point to evidence for in the capture. Never widen a
selector to "catch more" — a selector that matches recommendation carousels is worse than
one that fails loudly. Your output is a patch for a human to review; it is not applied
automatically.

${SHARED_RULES}`,
  tools: ['store_health'],
  maxTurns: 4,
}

export const AGENTS: AgentDefinition[] = [
  searchStrategist,
  productAnalyst,
  watchdog,
  storeMedic,
]

export function getAgent(id: string): AgentDefinition | undefined {
  return AGENTS.find((a) => a.id === id)
}

export interface RunAgentArgs {
  agent: AgentDefinition
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  sql: SqlPort
  llm?: Llm
  runSearch?: ToolDeps['runSearch']
}

export interface AgentRun extends CompletionResult {
  agentId: string
  /** Short lines for the chat pane, instead of raw tool JSON. */
  activity: string[]
}

/**
 * Run one agent turn.
 *
 * A missing Anthropic key is reported as a plain message rather than an exception: the
 * agents are an addition to the product, and search must keep working without them.
 */
export async function runAgent(args: RunAgentArgs): Promise<AgentRun> {
  const llm = args.llm ?? new Llm()
  const all = buildTools({ sql: args.sql, runSearch: args.runSearch })
  const tools = all.filter((t) => args.agent.tools.includes(t.name))

  try {
    const result = await llm.complete({
      task: args.agent.task,
      system: args.agent.system,
      messages: args.messages,
      tools,
      maxTurns: args.agent.maxTurns,
    })
    return { ...result, agentId: args.agent.id, activity: summarize(result, tools) }
  } catch (err) {
    if (err instanceof MissingCredentialsError) {
      return {
        text: `${err.message}`,
        toolCalls: [],
        stopReason: 'no_credentials',
        provider: 'anthropic',
        model: 'none',
        usage: { inputTokens: 0, outputTokens: 0 },
        agentId: args.agent.id,
        activity: [],
      }
    }
    throw err
  }
}

/** Render tool calls as compact status lines: "searched 9 stores · 47 results". */
function summarize(result: CompletionResult, _tools: ToolDefinition[]): string[] {
  return result.toolCalls.map((call) => {
    if (call.isError) return `${call.name} failed: ${String(call.output).slice(0, 80)}`
    const output = call.output as Record<string, unknown> | null

    if (call.name === 'search_stores' && output !== null) {
      const stores = Array.isArray(call.input['stores'])
        ? (call.input['stores'] as unknown[]).length
        : 'all'
      return `searched ${stores} stores for "${String(call.input['query'] ?? '')}" · ${
        output['resultCount'] ?? 0
      } results · ${output['groupCount'] ?? 0} products`
    }
    if (call.name === 'read_results' && output !== null) {
      return `read ${output['count'] ?? 0} stored listings matching "${String(call.input['contains'] ?? '')}"`
    }
    if (call.name === 'price_history' && output !== null) {
      return `price history: ${output['observations'] ?? 0} observations`
    }
    if (call.name === 'store_health' && Array.isArray(output)) {
      const broken = output.filter((r) => (r as { verdict?: string }).verdict === 'broken').length
      return `store health: ${output.length} stores, ${broken} red`
    }
    if (call.name === 'list_stores' && Array.isArray(output)) return `listed ${output.length} stores`
    if (call.name === 'create_watch') return `created a watch`
    if (call.name === 'raise_alert') return `raised an alert`
    return call.name
  })
}

/** Convenience for the API layer: products grouped for display. */
export type { Product }
