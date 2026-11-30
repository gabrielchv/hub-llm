import { z } from 'zod'

/**
 * Every setting the stack has, in one typed place, validated at boot.
 *
 * Bad configuration fails immediately with the offending path rather than at 2 a.m.
 * in the middle of a scrape.
 */

const configSchema = z.object({
  /** SQLite file. Both the database and the job queue live here. */
  databaseUrl: z.string().default('./data/hub.db'),
  /** Persistent Chrome profiles. Secret material: gitignored, never in a backup. */
  profilesDir: z.string().default('./profiles'),
  fixturesDir: z.string().default('./fixtures'),
  /** Captures kept for the repair agent when a store breaks. */
  capturesDir: z.string().default('./data/captures'),

  /** Real Chrome beats Chromium-for-Testing against Radware and DataDome. */
  chromePath: z.string().optional(),
  headless: z.boolean().default(true),
  /** Keep a store's browser context warm in case another job for it follows. */
  browserKeepAliveMs: z.number().int().positive().default(90_000),
  navTimeoutMs: z.number().int().positive().default(45_000),

  /** Concurrent HTTP-transport jobs. Browser jobs are always serialised to one. */
  httpConcurrency: z.number().int().min(1).max(16).default(4),
  /** Search results cache lifetime: cache the tail, verify the head. */
  resultTtlMs: z.number().int().positive().default(30 * 60 * 1000),
  jobLeaseMs: z.number().int().positive().default(5 * 60 * 1000),
  jobMaxAttempts: z.number().int().min(1).default(3),

  /** Postal code for shipping quotes and total landed cost. */
  cep: z.string().regex(/^\d{5}-?\d{3}$/).default('11500-000'),

  anthropicApiKey: z.string().optional(),
  deepseekApiKey: z.string().optional(),
  deepseekBaseUrl: z.string().default('https://api.deepseek.com/v1'),
  deepseekModel: z.string().default('deepseek-chat'),
  /**
   * Model used by every agent unless its definition overrides it. Agents route to
   * DeepSeek (see packages/llm), so an unset AGENT_MODEL follows the DeepSeek model
   * rather than defaulting to a model on a provider nothing is pointed at.
   */
  agentModel: z.string().optional(),
})

/**
 * `agentModel` is optional in the schema but never optional to a caller: loadConfig
 * resolves it to the DeepSeek model when AGENT_MODEL is unset.
 */
export type Config = Omit<z.infer<typeof configSchema>, 'agentModel'> & { agentModel: string }

function envBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback
  return /^(1|true|yes|on)$/i.test(value)
}

function envInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const n = Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : undefined
}

let cached: Config | null = null

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (cached !== null) return cached
  const parsed = configSchema.safeParse({
    databaseUrl: env['DATABASE_URL'],
    profilesDir: env['PROFILES_DIR'],
    fixturesDir: env['FIXTURES_DIR'],
    capturesDir: env['CAPTURES_DIR'],
    chromePath: env['CHROME_PATH'],
    headless: envBool(env['HEADLESS'], true),
    browserKeepAliveMs: envInt(env['BROWSER_KEEPALIVE_MS']),
    navTimeoutMs: envInt(env['NAV_TIMEOUT_MS']),
    httpConcurrency: envInt(env['HTTP_CONCURRENCY']),
    resultTtlMs: envInt(env['RESULT_TTL_MS']),
    jobLeaseMs: envInt(env['JOB_LEASE_MS']),
    jobMaxAttempts: envInt(env['JOB_MAX_ATTEMPTS']),
    cep: env['CEP'],
    anthropicApiKey: env['ANTHROPIC_API_KEY'],
    // The existing .env names the DeepSeek key OPENAI_API_KEY, since it was wired
    // through an OpenAI-compatible client. Both spellings are accepted.
    deepseekApiKey: env['DEEPSEEK_API_KEY'] ?? env['OPENAI_API_KEY'],
    deepseekBaseUrl: env['DEEPSEEK_BASE_URL'] ?? env['OPENAI_API_BASE_URL'],
    deepseekModel: env['DEEPSEEK_MODEL'] ?? env['SCRAPER_LLM_MODEL'],
    agentModel: env['AGENT_MODEL'],
  })

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n')
    throw new Error(`invalid configuration:\n${issues}`)
  }

  // Resolved after validation so AGENT_MODEL stays a plain override and the fallback
  // lives in one place instead of at every call site that reads agentModel.
  cached = { ...parsed.data, agentModel: parsed.data.agentModel ?? parsed.data.deepseekModel }
  return cached
}

/** Test seam: drop the memoised config. */
export function resetConfig(): void {
  cached = null
}
