import { loadConfig, type Config } from '@hub/config'
import { AnthropicProvider } from './anthropic.js'
import { DeepSeekProvider } from './deepseek.js'

/**
 * Provider routing.
 *
 * Which model runs which task is a table here, not imports scattered through the
 * codebase, so switching a task's provider is a one-line change. Claude drives the
 * agents; DeepSeek does the cheap high-volume text work.
 *
 * Nothing in this package participates in extraction. Prices and product fields come
 * from deterministic readers only — see packages/stores.
 */

export type Task =
  | 'agent.search-strategist'
  | 'agent.product-analyst'
  | 'agent.watchdog'
  | 'agent.store-medic'
  | 'bulk.query-rewrite'
  | 'bulk.title-normalize'
  | 'bulk.summarize'

export type ProviderName = 'anthropic' | 'deepseek'

export interface Route {
  provider: ProviderName
  model: string
  /** Anthropic effort level; ignored by DeepSeek. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  maxTokens: number
}

/**
 * The routing table.
 *
 * Agents run on Claude Opus 5 because tool-calling reliability is the whole reason the
 * previous stack was unreliable. Bulk text work runs on DeepSeek, where being wrong is
 * cheap and recoverable.
 */
export function routeFor(task: Task, config: Config = loadConfig()): Route {
  switch (task) {
    case 'agent.search-strategist':
      return { provider: 'anthropic', model: config.agentModel, effort: 'medium', maxTokens: 16_000 }
    case 'agent.product-analyst':
      return { provider: 'anthropic', model: config.agentModel, effort: 'high', maxTokens: 32_000 }
    case 'agent.watchdog':
      return { provider: 'anthropic', model: config.agentModel, effort: 'low', maxTokens: 8_000 }
    case 'agent.store-medic':
      return { provider: 'anthropic', model: config.agentModel, effort: 'high', maxTokens: 32_000 }
    case 'bulk.query-rewrite':
    case 'bulk.title-normalize':
    case 'bulk.summarize':
      return { provider: 'deepseek', model: config.deepseekModel, maxTokens: 2_000 }
    default: {
      const exhaustive: never = task
      throw new Error(`no route for task ${String(exhaustive)}`)
    }
  }
}

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  run(input: Record<string, unknown>): Promise<unknown> | unknown
}

export interface CompletionRequest {
  task: Task
  system: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  tools?: ToolDefinition[]
  /** Hard cap on agent loop turns, so a confused agent cannot spin forever. */
  maxTurns?: number
}

export interface ToolCallRecord {
  name: string
  input: Record<string, unknown>
  output: unknown
  isError: boolean
}

export interface CompletionResult {
  text: string
  toolCalls: ToolCallRecord[]
  stopReason: string | null
  provider: ProviderName
  model: string
  usage: { inputTokens: number; outputTokens: number }
}

export interface Provider {
  name: ProviderName
  complete(request: CompletionRequest, route: Route): Promise<CompletionResult>
}

/** Thrown when a provider has no credentials, so callers can report it precisely. */
export class MissingCredentialsError extends Error {
  constructor(readonly provider: ProviderName) {
    super(
      provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY is not set — agents cannot run. Scraping and search are unaffected.'
        : 'no DeepSeek key set (DEEPSEEK_API_KEY or OPENAI_API_KEY).',
    )
    this.name = 'MissingCredentialsError'
  }
}

export class Llm {
  private readonly providers = new Map<ProviderName, Provider>()

  constructor(private readonly config: Config = loadConfig()) {}

  /** Override a provider, which is how tests run the agents without network access. */
  register(provider: Provider): void {
    this.providers.set(provider.name, provider)
  }

  has(provider: ProviderName): boolean {
    if (this.providers.has(provider)) return true
    return provider === 'anthropic'
      ? this.config.anthropicApiKey !== undefined
      : this.config.deepseekApiKey !== undefined
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const route = routeFor(request.task, this.config)
    const provider = this.providerFor(route.provider)
    return provider.complete(request, route)
  }

  private providerFor(name: ProviderName): Provider {
    const registered = this.providers.get(name)
    if (registered !== undefined) return registered

    if (name === 'anthropic') {
      if (this.config.anthropicApiKey === undefined) throw new MissingCredentialsError('anthropic')
      const provider = new AnthropicProvider(this.config.anthropicApiKey)
      this.providers.set(name, provider)
      return provider
    }

    if (this.config.deepseekApiKey === undefined) throw new MissingCredentialsError('deepseek')
    const provider = new DeepSeekProvider(this.config.deepseekApiKey, this.config.deepseekBaseUrl)
    this.providers.set(name, provider)
    return provider
  }
}
