import type { Db } from '@hub/db'
import type { SqlPort } from '@hub/agents'

/**
 * The worker's implementation of the narrow SQL port the agents depend on.
 *
 * The agents package deliberately does not know about Drizzle or better-sqlite3: the
 * worker backs the port with its existing handle, the web app backs it with node:sqlite,
 * and tests back it with a plain object.
 */
export function sqlPortFor(db: Db): SqlPort {
  return {
    all: <T>(sql: string, ...params: unknown[]) =>
      db.$raw.prepare(sql).all(...(params as never[])) as T[],
    one: <T>(sql: string, ...params: unknown[]) =>
      db.$raw.prepare(sql).get(...(params as never[])) as T | undefined,
    run: (sql: string, ...params: unknown[]) => {
      const info = db.$raw.prepare(sql).run(...(params as never[]))
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) }
    },
  }
}
