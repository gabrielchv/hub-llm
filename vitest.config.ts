import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@hub/schema': r('./packages/schema/src/index.ts'),
      '@hub/db': r('./packages/db/src/index.ts'),
      '@hub/stores': r('./packages/stores/src/index.ts'),
      '@hub/scrape': r('./packages/scrape/src/index.ts'),
      '@hub/match': r('./packages/match/src/index.ts'),
      '@hub/llm': r('./packages/llm/src/index.ts'),
      '@hub/agents': r('./packages/agents/src/index.ts'),
      '@hub/config': r('./packages/config/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
})
