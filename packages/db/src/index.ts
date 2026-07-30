import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { DDL } from './ddl.js'
import * as schema from './schema.js'

export * from './schema.js'
export { DDL } from './ddl.js'

export type Db = BetterSQLite3Database<typeof schema> & { $raw: Database.Database }

/**
 * Open the database, creating the file and applying the schema if needed.
 *
 * Migration is idempotent DDL, so every process can call this on boot and the first
 * one wins. WAL plus a busy timeout is what lets the web app read while the worker
 * writes without either of them seeing 'database is locked'.
 */
export function openDb(url: string): Db {
  if (url !== ':memory:') mkdirSync(dirname(url), { recursive: true })
  const sqlite = new Database(url)
  for (const statement of DDL) sqlite.exec(statement)
  // $raw exposes the underlying handle for the handful of places that need real SQL
  // (PRAGMA introspection, UPSERT, correlated subqueries). Attached non-enumerably so
  // it never shows up in logs or serialisation.
  const db = drizzle(sqlite, { schema })
  Object.defineProperty(db, '$raw', { value: sqlite, enumerable: false })
  return db as unknown as Db
}

/** ISO-8601 with milliseconds, matching the SQLite defaults in the DDL. */
export function isoNow(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString()
}
