import 'server-only'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '@hub/config'

/**
 * The web app's data layer, on Node's built-in SQLite.
 *
 * Deliberately not better-sqlite3 + Drizzle, which the worker uses. A native module
 * inside a bundled Next server resolves its `.node` file relative to the bundle and
 * fails — `serverExternalPackages` and explicit webpack externals both failed to keep it
 * out. `node:sqlite` is part of the runtime, so there is nothing to bundle, nothing to
 * compile, and nothing to special-case in Docker.
 *
 * The cost is plain SQL here instead of the typed query builder. That is acceptable: the
 * app reads a handful of shapes and writes two rows, and the schema is owned and migrated
 * by packages/db either way.
 */

const globalForDb = globalThis as unknown as { hubSqlite?: DatabaseSync }

export function sqlite(): DatabaseSync {
  if (globalForDb.hubSqlite === undefined) {
    const db = new DatabaseSync(loadConfig().databaseUrl)
    // Match the worker's pragmas: WAL plus a wait, so reads never collide with writes.
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA foreign_keys = ON')
    globalForDb.hubSqlite = db
  }
  return globalForDb.hubSqlite
}

export function all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  return sqlite()
    .prepare(sql)
    .all(...(params as never[])) as T[]
}

export function one<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T | undefined {
  return sqlite()
    .prepare(sql)
    .get(...(params as never[])) as T | undefined
}

export function run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
  const result = sqlite()
    .prepare(sql)
    .run(...(params as never[]))
  return {
    changes: Number(result.changes),
    lastInsertRowid: Number(result.lastInsertRowid),
  }
}

export function isoNow(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString()
}

export function config() {
  return loadConfig()
}
