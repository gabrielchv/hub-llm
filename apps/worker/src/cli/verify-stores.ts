/**
 * pnpm verify:stores [store...] [--query "..."]
 *
 * Layer 3 of the test strategy: hit every store live, through the same pacing, heat,
 * session and transport machinery real traffic uses, and print the truth.
 *
 * Exit code is non-zero when any store with an adapter is not ok, so this doubles as
 * the acceptance gate. Stores with no adapter are listed separately — they are known
 * gaps, not regressions.
 */
import { openDb } from '@hub/db'
import { allStores, pendingStoreIds } from '@hub/stores'
import { formatBrl } from '@hub/schema'
import { createRuntime } from '../runtime.js'
import { Repo } from '../repo.js'
import { actionFor, runStoreFetch } from '../handlers.js'

/** Queries chosen so each store's own catalogue can actually answer them. */
/**
 * A second, deliberately unrelated query per store.
 *
 * Comparing the two result sets is the threshold-free way to catch a store answering a
 * different question: a search URL that silently redirects to a homepage or promotions
 * endpoint returns the *same* products no matter what is asked. This is what actually
 * caught KaBuM!'s ?query= form, and unlike a relevance percentage it cannot be fooled
 * by a store that pads thin stock with substitutes.
 */
const DISTINCTNESS_QUERIES: Record<string, string> = {
  amazon: 'cafeteira expresso',
  mercadolivre: 'cafeteira expresso',
  magalu: 'cafeteira expresso',
  americanas: 'cafeteira expresso',
  casasbahia: 'cafeteira expresso',
  shopee: 'cafeteira expresso',
  aliexpress: 'cafeteira expresso',
  netshoes: 'bola de futebol',
  centauro: 'bola de futebol',
  kabum: 'teclado mecanico',
  enjoei: 'bolsa couro',
  olx: 'bicicleta aro 29',
}

const DEFAULT_QUERIES: Record<string, string> = {
  amazon: 'vans half cab',
  mercadolivre: 'tenis vans half cab',
  magalu: 'fone bluetooth',
  americanas: 'tenis vans',
  casasbahia: 'geladeira frost free',
  shopee: 'tenis vans',
  aliexpress: 'tenis vans',
  netshoes: 'tenis vans',
  centauro: 'tenis vans',
  kabum: 'ssd 1tb',
  enjoei: 'tenis vans',
  olx: 'tenis vans',
}

async function main(): Promise<number> {
  const args = process.argv.slice(2)
  const skipDistinctness = args.includes('--no-distinctness')
  const queryFlag = args.indexOf('--query')
  const overrideQuery = queryFlag >= 0 ? args[queryFlag + 1] : undefined
  const requested = args.filter((a) => !a.startsWith('--') && a !== overrideQuery)

  const { config, browser, pacer } = createRuntime()
  const db = openDb(config.databaseUrl)
  const repo = new Repo(db)

  // Carry heat across runs: a store that was hot an hour ago should still be paced.
  for (const [storeId, heat] of Object.entries(repo.heatByStore())) {
    pacer.prime(storeId as never, heat)
  }

  const stores = allStores().filter((s) => requested.length === 0 || requested.includes(s.id))
  if (stores.length === 0) {
    console.error(`no matching stores. known: ${allStores().map((s) => s.id).join(', ')}`)
    return 2
  }

  console.log(`verifying ${stores.length} store(s) live\n`)
  const header = [
    'store'.padEnd(14),
    'verdict'.padEnd(9),
    'n'.padStart(4),
    'transport'.padEnd(10),
    'ms'.padStart(7),
    'heat'.padEnd(5),
    'detail',
  ].join(' ')
  console.log(header)
  console.log('-'.repeat(header.length + 20))

  const failures: Array<{ storeId: string; reason: string; action: string; detail: string }> = []

  try {
    for (const store of stores) {
      const query = overrideQuery ?? DEFAULT_QUERIES[store.id] ?? 'tenis vans'
      const outcome = await runStoreFetch(
        { db, repo, browser, pacer, config },
        { storeId: store.id, query, page: 1, useCache: false },
      )

      const v = outcome.verdict
      console.log(
        [
          store.id.padEnd(14),
          v.status.padEnd(9),
          String(v.resultCount).padStart(4),
          outcome.transport.padEnd(10),
          String(outcome.latencyMs).padStart(7),
          pacer.heatOf(store.id).padEnd(5),
          (v.detail ?? '').slice(0, 60),
        ].join(' '),
      )

      if (v.status === 'ok') {
        for (const p of outcome.products.slice(0, 2)) {
          console.log(`${' '.repeat(16)}${formatBrl(p.priceBrl).padStart(12)}  ${p.title.slice(0, 58)}`)
        }

        // Distinctness: ask something unrelated and require a different answer.
        if (!skipDistinctness && overrideQuery === undefined) {
          const other = DISTINCTNESS_QUERIES[store.id] ?? 'cafeteira expresso'
          const second = await runStoreFetch(
            { db, repo, browser, pacer, config },
            { storeId: store.id, query: other, page: 1, useCache: false },
          )
          const overlap = jaccard(
            outcome.products.map((p) => p.canonicalUrl),
            second.products.map((p) => p.canonicalUrl),
          )
          const identical = second.products.length > 0 && overlap > 0.8
          console.log(
            `${' '.repeat(16)}distinctness: "${other}" -> ${second.products.length} results, ` +
              `${Math.round(overlap * 100)}% overlap${identical ? '  <-- SAME LIST' : ''}`,
          )
          if (identical) {
            failures.push({
              storeId: store.id,
              reason: 'irrelevant_results',
              action: 'the search URL is not applying the query — check the URL shape',
              detail: `two unrelated queries returned ${Math.round(overlap * 100)}% the same products`,
            })
          }
        }
      } else {
        failures.push({
          storeId: store.id,
          reason: v.reason ?? 'unknown',
          action: actionFor(v.reason),
          detail: v.detail ?? '',
        })
      }
    }
  } finally {
    await browser.close()
  }

  const pending = pendingStoreIds()
  console.log('')
  if (failures.length === 0) {
    console.log(`all ${stores.length} store(s) ok`)
  } else {
    console.log(`${failures.length} of ${stores.length} store(s) not ok:`)
    for (const f of failures) {
      console.log(`  ${f.storeId.padEnd(14)} ${f.reason.padEnd(18)} -> ${f.action}`)
      if (f.detail !== '') console.log(`  ${' '.repeat(14)} ${f.detail.slice(0, 90)}`)
    }
  }
  if (pending.length > 0) {
    console.log(`\nno adapter yet: ${pending.join(', ')}`)
  }

  db.$raw.close()
  return failures.length === 0 ? 0 : 1
}

/** Overlap between two result sets, by canonical URL. */
function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const left = new Set(a)
  const right = new Set(b)
  let shared = 0
  for (const item of left) if (right.has(item)) shared += 1
  return shared / Math.min(left.size, right.size)
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
