import type {
  CompletionRequest,
  CompletionResult,
  Provider,
  Route,
  ToolCallRecord,
  ToolDefinition,
} from './index.js'

/**
 * DeepSeek over its OpenAI-compatible endpoint, driving both bulk text work and the
 * agent loop.
 *
 * Tool calling here is the known weak point — it is why the design originally sent
 * agents to Claude. Two concessions are made for it and neither is optional:
 * malformed `arguments` JSON is reported back to the model as a tool error instead of
 * throwing, and a tool call naming something that does not exist is answered rather
 * than dropped. A model that cannot be trusted to emit valid JSON must still be given
 * a way to recover from its own output.
 *
 * Nothing in this package participates in extraction. Prices and product fields come
 * from deterministic readers only — see packages/stores.
 */

interface OpenAiToolCall {
  id: string
  type?: string
  function?: { name?: string; arguments?: string }
}

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_calls?: OpenAiToolCall[]
  tool_call_id?: string
}

interface OpenAiResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAiToolCall[] }
    finish_reason?: string
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

export class DeepSeekProvider implements Provider {
  readonly name = 'deepseek' as const

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
  ) {}

  async complete(request: CompletionRequest, route: Route): Promise<CompletionResult> {
    const definitions = request.tools ?? []
    const byName = new Map(definitions.map((t) => [t.name, t]))
    const tools = definitions.map(toOpenAiTool)

    const messages: OpenAiMessage[] = [
      { role: 'system', content: request.system },
      ...request.messages.map((m) => ({ role: m.role, content: m.content }) as OpenAiMessage),
    ]

    const toolCalls: ToolCallRecord[] = []
    let inputTokens = 0
    let outputTokens = 0
    let stopReason: string | null = null

    // No tools means one round trip, which is the bulk-text path.
    const maxTurns = tools.length === 0 ? 1 : (request.maxTurns ?? 8)

    for (let turn = 0; turn < maxTurns; turn += 1) {
      const body = await this.post({
        model: route.model,
        max_tokens: route.maxTokens,
        temperature: 0,
        messages,
        ...(tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
      })

      inputTokens += body.usage?.prompt_tokens ?? 0
      outputTokens += body.usage?.completion_tokens ?? 0

      const choice = body.choices?.[0]
      stopReason = choice?.finish_reason ?? null
      const message = choice?.message
      const requested = message?.tool_calls ?? []

      if (requested.length === 0) {
        return {
          text: (message?.content ?? '').trim(),
          toolCalls,
          stopReason,
          provider: this.name,
          model: route.model,
          usage: { inputTokens, outputTokens },
        }
      }

      messages.push({
        role: 'assistant',
        content: message?.content ?? null,
        tool_calls: requested,
      })

      for (const call of requested) {
        const name = call.function?.name ?? ''
        const { input, parseError } = parseArguments(call.function?.arguments)

        if (parseError !== null) {
          const detail = `arguments were not valid JSON: ${parseError}`
          toolCalls.push({ name, input, output: detail, isError: true })
          messages.push({ role: 'tool', tool_call_id: call.id, content: detail })
          continue
        }

        const tool = byName.get(name)
        if (tool === undefined) {
          const detail = `unknown tool: ${name}`
          toolCalls.push({ name, input, output: detail, isError: true })
          messages.push({ role: 'tool', tool_call_id: call.id, content: detail })
          continue
        }

        try {
          const output = await tool.run(input)
          toolCalls.push({ name, input, output, isError: false })
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(output ?? null),
          })
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          toolCalls.push({ name, input, output: detail, isError: true })
          // Returned as a result rather than thrown: the agent can adapt, and a
          // tool_call left unanswered is a protocol error.
          messages.push({ role: 'tool', tool_call_id: call.id, content: detail })
        }
      }
    }

    return {
      text: `Stopped after ${maxTurns} turns without a final answer.`,
      toolCalls,
      stopReason: 'max_turns',
      provider: this.name,
      model: route.model,
      usage: { inputTokens, outputTokens },
    }
  }

  private async post(payload: Record<string, unknown>): Promise<OpenAiResponse> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/chat/completions`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 120_000)

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })

      if (!res.ok) {
        throw new Error(`DeepSeek ${res.status}: ${(await res.text()).slice(0, 300)}`)
      }

      return (await res.json()) as OpenAiResponse
    } finally {
      clearTimeout(timer)
    }
  }
}

function toOpenAiTool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }
}

/**
 * Tolerant argument decoding.
 *
 * An empty or absent string is a no-argument call, not a failure. Anything else that
 * does not parse to an object is handed back to the model as an error it can retry.
 */
function parseArguments(raw: string | undefined): {
  input: Record<string, unknown>
  parseError: string | null
} {
  const text = (raw ?? '').trim()
  if (text === '') return { input: {}, parseError: null }

  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { input: {}, parseError: 'expected a JSON object' }
    }
    return { input: parsed as Record<string, unknown>, parseError: null }
  } catch (err) {
    return { input: {}, parseError: err instanceof Error ? err.message : String(err) }
  }
}
