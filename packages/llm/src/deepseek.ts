import type { CompletionRequest, CompletionResult, Provider, Route } from './index.js'

/**
 * DeepSeek over its OpenAI-compatible endpoint, for bulk text work only: query
 * rewriting, title normalisation, summaries.
 *
 * No tool calling here on purpose. Weak native tool-calling was the known reliability
 * risk in the previous stack, so anything that needs tools goes to Claude.
 */
export class DeepSeekProvider implements Provider {
  readonly name = 'deepseek' as const

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
  ) {}

  async complete(request: CompletionRequest, route: Route): Promise<CompletionResult> {
    if ((request.tools ?? []).length > 0) {
      throw new Error(
        'DeepSeek route was given tools. Tool-using work belongs on the Claude route — ' +
          'see routeFor() in packages/llm.',
      )
    }

    const url = `${this.baseUrl.replace(/\/$/, '')}/chat/completions`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60_000)

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: route.model,
          max_tokens: route.maxTokens,
          temperature: 0,
          messages: [
            { role: 'system', content: request.system },
            ...request.messages.map((m) => ({ role: m.role, content: m.content })),
          ],
        }),
        signal: controller.signal,
      })

      if (!res.ok) {
        throw new Error(`DeepSeek ${res.status}: ${(await res.text()).slice(0, 300)}`)
      }

      const body = (await res.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }

      const text = body.choices?.[0]?.message?.content ?? ''
      return {
        text: text.trim(),
        toolCalls: [],
        stopReason: body.choices?.[0]?.finish_reason ?? null,
        provider: this.name,
        model: route.model,
        usage: {
          inputTokens: body.usage?.prompt_tokens ?? 0,
          outputTokens: body.usage?.completion_tokens ?? 0,
        },
      }
    } finally {
      clearTimeout(timer)
    }
  }
}
