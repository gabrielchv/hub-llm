/**
 * pnpm data:reconcile
 *
 * Re-apply current adapter rules to what is already stored, and drop the result cache.
 *
 * Needed because a rules change only affects future fetches: rows written before a new
 * rejectTitle rule stay in the database and keep appearing in results. This is the
 * cleanup step for that, and it prints what it removed rather than doing it silently.
 */
import { openDb } from '@hub/db'
import { loadConfig } from '@hub/config'
import { allStores } from '@hub/stores'

const config = loadConfig()
const db = openDb(config.databaseUrl)

let removed = 0
for (const store of allStores()) {
  if (store.rejectTitle === undefined) continue
  const rows = db.$raw
    .prepare(`SELECT id, title FROM products WHERE store_id = ?`)
    .all(store.id) as Array<{ id: number; title: string }>
  const offenders = rows.filter((r) => store.rejectTitle?.test(r.title) === true)
  if (offenders.length === 0) continue

  const del = db.$raw.prepare(`DELETE FROM products WHERE id = ?`)
  db.$raw.transaction(() => {
    for (const row of offenders) del.run(row.id)
  })()

  removed += offenders.length
  console.log(`${store.id}: removed ${offenders.length} listing(s) rejected by current rules`)
  for (const row of offenders.slice(0, 3)) console.log(`    ${row.title.slice(0, 70)}`)
}

const cache = db.$raw.prepare(`DELETE FROM result_cache`).run()
console.log(`\nremoved ${removed} stored listing(s); cleared ${cache.changes} cache entr(ies)`)
db.$raw.close()
