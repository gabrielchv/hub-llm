import Anthropic from '@anthropic-ai/sdk'
import type {
  CompletionRequest,
  CompletionResult,
  Provider,
  Route,
  ToolCallRecord,
  ToolDefinition,
} from './index.js'

/**
 * Claude, driving the agent loop.
 *
 * Adaptive thinking is on and `effort` comes from the routing table. The loop is written
 * out rather than delegated to the SDK's tool runner so that every tool result is
 * inspected and recorded before it goes back to the model — that record is what the chat
 * pane renders as "searched 9 stores · 47 results" instead of raw JSON, and what makes an
 * agent's actions auditable after the fact.
 *
 * `maxTurns` is a hard stop. An agent that keeps calling tools without concluding is a
 * bug, and it should surface as a truncated answer rather than an unbounded bill.
 */
export class AnthropicProvider implements Provider {
  readonly name = 'anthropic' as const
  private readonly client: Anthropic

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey })
  }

  async complete(request: CompletionRequest, route: Route): Promise<CompletionResult> {
    const tools = (request.tools ?? []).map(toAnthropicTool)
    const byName = new Map((request.tools ?? []).map((t) => [t.name, t]))
    const messages: Anthropic.MessageParam[] = request.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }))

    const toolCalls: ToolCallRecord[] = []
    let inputTokens = 0
    let outputTokens = 0
    let stopReason: string | null = null
    const maxTurns = request.maxTurns ?? 8

    for (let turn = 0; turn < maxTurns; turn += 1) {
      const response = await this.client.messages.create({
        model: route.model,
        max_tokens: route.maxTokens,
        system: request.system,
        thinking: { type: 'adaptive' },
        output_config: route.effort ? { effort: route.effort } : undefined,
        ...(tools.length > 0 ? { tools } : {}),
        messages,
      })

      inputTokens += response.usage.input_tokens
      outputTokens += response.usage.output_tokens
      stopReason = response.stop_reason ?? null

      // Safety classifiers can decline; check before reading content.
      if (response.stop_reason === 'refusal') {
        return {
          text: 'The model declined this request.',
          toolCalls,
          stopReason: 'refusal',
          provider: this.name,
          model: response.model,
          usage: { inputTokens, outputTokens },
        }
      }

      const toolUses = response.content.filter(
        (block): block is Anthropic.ToolUseBlock => block.type === 'tool_use',
      )

      if (toolUses.length === 0) {
        return {
          text: textOf(response.content),
          toolCalls,
          stopReason,
          provider: this.name,
          model: response.model,
          usage: { inputTokens, outputTokens },
        }
      }

      messages.push({ role: 'assistant', content: response.content })

      // All results for one assistant turn go back in a single user message; splitting
      // them teaches the model to stop making parallel calls.
      const results: Anthropic.ToolResultBlockParam[] = []
      for (const use of toolUses) {
        const tool = byName.get(use.name)
        const input = (use.input ?? {}) as Record<string, unknown>
        if (tool === undefined) {
          toolCalls.push({ name: use.name, input, output: 'unknown tool', isError: true })
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: `unknown tool: ${use.name}`,
            is_error: true,
          })
          continue
        }
        try {
          const output = await tool.run(input)
          toolCalls.push({ name: use.name, input, output, isError: false })
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: JSON.stringify(output ?? null),
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          toolCalls.push({ name: use.name, input, output: message, isError: true })
          // Returned as a result rather than thrown: the agent can adapt, and dropping
          // a tool_result for a tool_use the model made is a protocol error.
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: message,
            is_error: true,
          })
        }
      }
      messages.push({ role: 'user', content: results })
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
}

function toAnthropicTool(tool: ToolDefinition): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema as Anthropic.Tool['input_schema'],
  }
}

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
}
