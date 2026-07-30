import { beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { DDL } from '@hub/db'
import type { SqlPort } from '@hub/agents'
import { Llm, type CompletionRequest, type CompletionResult, type Provider, type Route } from '@hub/llm'
import type { Product } from '@hub/schema'
import { AGENTS, buildTools, getAgent, runAgent, searchStrategist } from '@hub/agents'

/** The SqlPort the worker and the web app both implement, here over an in-memory file. */
function memorySql(): SqlPort {
  const db = new DatabaseSync(':memory:')
  for (const statement of DDL) {
    // WAL is meaningless in memory and PRAGMA journal_mode returns a row.
    if (statement.startsWith('PRAGMA journal_mode')) continue
    db.exec(statement)
  }
  return {
    all: (sql, ...params) => db.prepare(sql).all(...(params as never[])) as never,
    one: (sql, ...params) => db.prepare(sql).get(...(params as never[])) as never,
    run: (sql, ...params) => {
      const r = db.prepare(sql).run(...(params as never[]))
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
    },
  }
}

/**
 * Agents are exercised against a stub provider, so the tool contract, the activity
 * summaries and the no-credentials path are all covered without a network call.
 */

function product(over: Partial<Product> = {}): Product {
  return {
    storeId: 'kabum',
    title: 'SSD Kingston NV3 1TB M.2',
    priceBrl: 999,
    originalPriceBrl: null,
    shippingBrl: 0,
    freeShipping: true,
    url: 'https://www.kabum.com.br/produto/1/ssd',
    canonicalUrl: 'https://www.kabum.com.br/produto/1/ssd',
    image: null,
    seller: 'KaBuM!',
    rating: null,
    reviewsCount: null,
    inStock: true,
    condition: 'new',
    modelCode: 'SNV3S1000G',
    sourceStrategy: 'embeddedJson',
    capturedAt: '2026-07-30T00:00:00.000Z',
    ...over,
  }
}

/** Replays a scripted sequence of model turns. */
class StubProvider implements Provider {
  readonly name = 'anthropic' as const
  calls: CompletionRequest[] = []

  constructor(private readonly script: Array<{ tool?: { name: string; input: Record<string, unknown> }; text?: string }>) {}

  async complete(request: CompletionRequest, _route: Route): Promise<CompletionResult> {
    this.calls.push(request)
    const toolCalls: CompletionResult['toolCalls'] = []
    const byName = new Map((request.tools ?? []).map((t) => [t.name, t]))

    for (const step of this.script) {
      if (step.tool === undefined) continue
      const tool = byName.get(step.tool.name)
      if (tool === undefined) {
        toolCalls.push({ name: step.tool.name, input: step.tool.input, output: 'unknown tool', isError: true })
        continue
      }
      const output = await tool.run(step.tool.input)
      toolCalls.push({ name: step.tool.name, input: step.tool.input, output, isError: false })
    }

    return {
      text: this.script.find((s) => s.text !== undefined)?.text ?? '',
      toolCalls,
      stopReason: 'end_turn',
      provider: 'anthropic',
      model: 'stub',
      usage: { inputTokens: 10, outputTokens: 20 },
    }
  }
}

describe('agent definitions', () => {
  it('defines the four agents from the design', () => {
    expect(AGENTS.map((a) => a.id).sort()).toEqual([
      'product-analyst',
      'search-strategist',
      'store-medic',
      'watchdog',
    ])
  })

  it('gives every agent a tool set drawn from the real tool list', () => {
    const available = new Set(buildTools({ sql: memorySql() }).map((t) => t.name))
    for (const agent of AGENTS) {
      expect(agent.tools.length).toBeGreaterThan(0)
      for (const tool of agent.tools) {
        expect(available.has(tool), `${agent.id} wants unknown tool ${tool}`).toBe(true)
      }
    }
  })

  it('tells every agent not to invent prices or hide a broken store', () => {
    for (const agent of AGENTS) {
      expect(agent.system).toMatch(/total landed cost/i)
      expect(agent.system).toMatch(/store is unavailable|store_health|blocked store/i)
    }
  })

  it('does not give the watchdog permission to ask questions', () => {
    expect(getAgent('watchdog')?.system).toMatch(/unattended|do not ask/i)
  })
})

describe('tools', () => {
  let sql: SqlPort

  beforeEach(() => {
    sql = memorySql()
  })

  it('lists stores with their session requirements', async () => {
    const listStores = buildTools({ sql }).find((t) => t.name === 'list_stores')!
    const out = (await listStores.run({})) as Array<{ id: string; session: string }>
    expect(out.length).toBeGreaterThan(0)
    expect(out.find((s) => s.id === 'amazon')?.session).toBe('never')
  })

  it('read_results returns nothing before anything is stored', async () => {
    const read = buildTools({ sql }).find((t) => t.name === 'read_results')!
    const out = (await read.run({ contains: 'ssd' })) as { count: number }
    expect(out.count).toBe(0)
  })

  it('search_stores reports unavailability instead of pretending', async () => {
    const search = buildTools({ sql }).find((t) => t.name === 'search_stores')!
    const out = (await search.run({ query: 'ssd 1tb' })) as { error?: string }
    expect(out.error).toMatch(/not available|read_results/)
  })

  it('search_stores groups results and reports totals', async () => {
    const search = buildTools({
      sql,
      runSearch: async () => [
        product(),
        product({
          storeId: 'amazon',
          canonicalUrl: 'https://www.amazon.com.br/dp/X',
          url: 'https://www.amazon.com.br/dp/X',
          priceBrl: 950,
          shippingBrl: 30,
        }),
      ],
    }).find((t) => t.name === 'search_stores')!

    const out = (await search.run({ query: 'ssd 1tb' })) as {
      resultCount: number
      groupCount: number
      groups: Array<{ bestTotalBrl: number | null }>
    }
    expect(out.resultCount).toBe(2)
    // Same part number, so one product with the cheaper total in front.
    expect(out.groupCount).toBe(1)
    expect(out.groups[0]?.bestTotalBrl).toBe(980)
  })

  it('create_watch persists a watch', async () => {
    const create = buildTools({ sql }).find((t) => t.name === 'create_watch')!
    const out = (await create.run({ query: 'ssd 1tb', targetPriceBrl: 800 })) as { watchId: number }
    expect(out.watchId).toBeGreaterThan(0)
    expect(sql.all('SELECT query, target_price_brl FROM watches')).toHaveLength(1)
  })

  it('raise_alert writes to the inbox', async () => {
    const raise = buildTools({ sql }).find((t) => t.name === 'raise_alert')!
    await raise.run({ type: 'price_drop', title: 'SSD dropped', body: 'now R$ 899' })
    const rows = sql.all<{ type: string }>('SELECT type, title FROM alerts')
    expect(rows[0]?.type).toBe('price_drop')
  })

  it('rejects an empty query rather than searching for nothing', async () => {
    const search = buildTools({ sql, runSearch: async () => [] }).find((t) => t.name === 'search_stores')!
    expect((await search.run({ query: '   ' })) as { error?: string }).toHaveProperty('error')
  })
})

describe('runAgent', () => {
  let sql: SqlPort

  beforeEach(() => {
    sql = memorySql()
  })

  it('runs tools and summarises them as activity lines', async () => {
    const llm = new Llm()
    llm.register(
      new StubProvider([
        { tool: { name: 'list_stores', input: {} } },
        { tool: { name: 'search_stores', input: { query: 'ssd 1tb' } } },
        { text: 'Cheapest is KaBuM! at R$ 999 with free shipping.' },
      ]),
    )

    const run = await runAgent({
      agent: searchStrategist,
      messages: [{ role: 'user', content: 'cheapest 1tb ssd' }],
      sql,
      llm,
      runSearch: async () => [product()],
    })

    expect(run.text).toContain('KaBuM!')
    expect(run.activity[0]).toMatch(/listed \d+ stores/)
    expect(run.activity[1]).toMatch(/searched all stores for "ssd 1tb" · 1 results/)
  })

  it('reports a missing key as a message, leaving search unaffected', async () => {
    // No provider registered and no key configured: the agent must not throw.
    const llm = new Llm({
      databaseUrl: ':memory:',
      profilesDir: './profiles',
      fixturesDir: './fixtures',
      capturesDir: './captures',
      headless: true,
      browserKeepAliveMs: 1,
      navTimeoutMs: 1,
      httpConcurrency: 1,
      resultTtlMs: 1,
      jobLeaseMs: 1,
      jobMaxAttempts: 1,
      cep: '11500-000',
      deepseekBaseUrl: 'https://api.deepseek.com/v1',
      deepseekModel: 'deepseek-chat',
      agentModel: 'claude-opus-5',
    })

    const run = await runAgent({
      agent: searchStrategist,
      messages: [{ role: 'user', content: 'hi' }],
      sql,
      llm,
    })
    expect(run.stopReason).toBe('no_credentials')
    expect(run.text).toMatch(/ANTHROPIC_API_KEY/)
  })

  it('only exposes the tools its definition allows', async () => {
    const llm = new Llm()
    const stub = new StubProvider([{ text: 'ok' }])
    llm.register(stub)

    await runAgent({
      agent: searchStrategist,
      messages: [{ role: 'user', content: 'hi' }],
      sql,
      llm,
    })

    const offered = (stub.calls[0]?.tools ?? []).map((t) => t.name).sort()
    expect(offered).toEqual([...searchStrategist.tools].sort())
    expect(offered).not.toContain('raise_alert')
  })
})
