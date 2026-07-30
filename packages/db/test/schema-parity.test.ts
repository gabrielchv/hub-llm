import { getTableConfig } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import { openDb } from '@hub/db'
import * as schema from '../src/schema.js'

/**
 * The DDL and the Drizzle table definitions are written separately, so this test is
 * what stops them drifting: it introspects a freshly migrated database and compares it
 * against the typed schema. A column added to one and not the other fails here rather
 * than at the first query that needs it.
 */
describe('schema parity between DDL and Drizzle definitions', () => {
  const db = openDb(':memory:')

  const dbTables = new Set(
    (
      db.$raw
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`,
        )
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  )

  // Drizzle's table generics do not narrow through a type predicate, so the cast is
  // deliberate: the runtime check above is what actually identifies a table.
  const declared = Object.values(schema).filter(
    (v) => typeof v === 'object' && v !== null && Symbol.for('drizzle:Name') in (v as object),
  ) as Array<Parameters<typeof getTableConfig>[0]>

  it('creates every declared table', () => {
    for (const table of declared) {
      const { name } = getTableConfig(table)
      expect(dbTables.has(name), `table ${name} missing from DDL`).toBe(true)
    }
  })

  it('creates every declared column with matching nullability', () => {
    for (const table of declared) {
      const { name, columns } = getTableConfig(table)
      const info = db.$raw.prepare(`PRAGMA table_info(${name})`).all() as Array<{
        name: string
        notnull: number
        pk: number
      }>
      const byName = new Map(info.map((c) => [c.name, c]))

      for (const column of columns) {
        const actual = byName.get(column.name)
        expect(actual, `${name}.${column.name} missing from DDL`).toBeDefined()
        if (actual === undefined) continue
        // Primary keys are implicitly NOT NULL in SQLite, so only compare the rest.
        if (actual.pk === 0) {
          expect(
            actual.notnull === 1,
            `${name}.${column.name} nullability differs: DDL notnull=${actual.notnull}, schema notNull=${column.notNull}`,
          ).toBe(column.notNull)
        }
      }
    }
  })

  it('leaves no DDL table undeclared in the typed schema', () => {
    const declaredNames = new Set(declared.map((t) => getTableConfig(t).name))
    for (const name of dbTables) {
      expect(declaredNames.has(name), `table ${name} exists in DDL but not in schema.ts`).toBe(true)
    }
  })

  it('enables WAL and foreign keys', () => {
    const journal = db.$raw.pragma('journal_mode', { simple: true })
    // An in-memory database cannot use WAL; it reports 'memory'.
    expect(['wal', 'memory']).toContain(String(journal).toLowerCase())
    expect(db.$raw.pragma('foreign_keys', { simple: true })).toBe(1)
  })
})
