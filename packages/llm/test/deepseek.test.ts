import { afterEach, describe, expect, it, vi } from 'vitest'
import { DeepSeekProvider } from '../src/deepseek.js'
import { routeFor, type CompletionRequest, type Route, type ToolDefinition } from '../src/index.js'

const route: Route = { provider: 'deepseek', model: 'deepseek-chat', maxTokens: 1_000 }

/** One queued HTTP response per model turn, in order. */
function stubFetch(turns: Array<Record<string, unknown>>): { bodies: Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = []
  let turn = 0

  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body) as Record<string, unknown>)
    const body = turns[Math.min(turn, turns.length - 1)]
    turn += 1
    return {
      ok: true,
      json: async () => body,
    } as unknown as Response
  })

  return { bodies }
}

function assistantText(text: string): Record<string, unknown> {
  return {
    choices: [{ message: { content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }
}

function assistantToolCall(name: string, args: string): Record<string, unknown> {
  return {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name, arguments: args } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 8 },
  }
}

function request(over: Partial<CompletionRequest> = {}): CompletionRequest {
  return {
    task: 'agent.search-strategist',
    system: 'you are a test',
    messages: [{ role: 'user', content: 'hi' }],
    ...over,
  }
}

function echoTool(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'echo',
    description: 'echoes its input',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    run: (input) => ({ echoed: input['value'] }),
    ...over,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('routeFor', () => {
  it('sends every task to DeepSeek', () => {
    const tasks = [
      'agent.search-strategist',
      'agent.product-analyst',
      'agent.watchdog',
      'agent.store-medic',
      'bulk.query-rewrite',
      'bulk.title-normalize',
      'bulk.summarize',
    ] as const

    for (const task of tasks) {
      expect(routeFor(task).provider).toBe('deepseek')
    }
  })
})

describe('DeepSeekProvider', () => {
  it('returns text without tools in a single round trip', async () => {
    const { bodies } = stubFetch([assistantText('  olá  ')])
    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request(),
      route,
    )

    expect(result.text).toBe('olá')
    expect(result.toolCalls).toEqual([])
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]?.['tools']).toBeUndefined()
  })

  it('runs a tool, feeds the result back, and returns the final answer', async () => {
    const { bodies } = stubFetch([
      assistantToolCall('echo', JSON.stringify({ value: 'ping' })),
      assistantText('done'),
    ])

    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()] }),
      route,
    )

    expect(result.text).toBe('done')
    expect(result.toolCalls).toEqual([
      { name: 'echo', input: { value: 'ping' }, output: { echoed: 'ping' }, isError: false },
    ])
    // Usage accumulates across turns rather than reporting only the last one.
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 13 })

    // The second request must carry the assistant tool_call and the tool result,
    // paired by id — an unanswered tool_call is a protocol error.
    const second = bodies[1]?.['messages'] as Array<Record<string, unknown>>
    expect(second.at(-2)).toMatchObject({ role: 'assistant' })
    expect(second.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call_1',
      content: JSON.stringify({ echoed: 'ping' }),
    })
  })

  it('sends tools in OpenAI function shape', async () => {
    const { bodies } = stubFetch([assistantText('ok')])
    await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()] }),
      route,
    )

    expect(bodies[0]?.['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'echo',
          description: 'echoes its input',
          parameters: { type: 'object', properties: { value: { type: 'string' } } },
        },
      },
    ])
    expect(bodies[0]?.['tool_choice']).toBe('auto')
  })

  it('reports malformed tool arguments back to the model instead of throwing', async () => {
    stubFetch([assistantToolCall('echo', '{value: ping'), assistantText('recovered')])

    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()] }),
      route,
    )

    expect(result.text).toBe('recovered')
    expect(result.toolCalls[0]?.isError).toBe(true)
    expect(String(result.toolCalls[0]?.output)).toContain('not valid JSON')
  })

  it('treats empty arguments as a no-argument call', async () => {
    stubFetch([assistantToolCall('echo', ''), assistantText('ok')])

    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()] }),
      route,
    )

    expect(result.toolCalls[0]).toMatchObject({ input: {}, isError: false })
  })

  it('answers a call naming a tool that does not exist', async () => {
    stubFetch([assistantToolCall('nope', '{}'), assistantText('ok')])

    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()] }),
      route,
    )

    expect(result.toolCalls[0]).toMatchObject({ name: 'nope', isError: true })
    expect(String(result.toolCalls[0]?.output)).toContain('unknown tool')
  })

  it('returns a throwing tool as a tool error the agent can adapt to', async () => {
    stubFetch([assistantToolCall('echo', '{}'), assistantText('ok')])

    const boom = echoTool({
      run: () => {
        throw new Error('store is down')
      },
    })
    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [boom] }),
      route,
    )

    expect(result.toolCalls[0]).toMatchObject({ isError: true, output: 'store is down' })
    expect(result.text).toBe('ok')
  })

  it('stops at maxTurns rather than looping forever', async () => {
    const { bodies } = stubFetch([assistantToolCall('echo', '{}')])

    const result = await new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(
      request({ tools: [echoTool()], maxTurns: 3 }),
      route,
    )

    expect(result.stopReason).toBe('max_turns')
    expect(bodies).toHaveLength(3)
  })

  it('surfaces an HTTP error with the status and body', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        ({
          ok: false,
          status: 402,
          text: async () => 'Insufficient Balance',
        }) as unknown as Response,
    )

    await expect(
      new DeepSeekProvider('k', 'https://api.deepseek.com/v1').complete(request(), route),
    ).rejects.toThrow(/DeepSeek 402: Insufficient Balance/)
  })
})
