/**
 * pnpm fixtures:record <store> "<query>" [--name NAME] [--page N]
 *
 * Fetch a store live, scrub the capture, write it plus the golden it currently
 * produces. The golden lands as a reviewable git diff, which is how a parser change
 * that silently drops a field becomes visible.
 */
import { getStore, pendingStoreIds, readCapture } from '@hub/stores'
import { fetchStorePage, makeGolden, writeCapture, writeGolden } from '@hub/scrape'
import { createRuntime } from '../runtime.js'

async function main(): Promise<number> {
  const [storeId, query, ...rest] = process.argv.slice(2)

  if (!storeId || !query) {
    console.error('usage: pnpm fixtures:record <store> "<query>" [--name NAME] [--page N]')
    console.error(`pending stores (no adapter yet): ${pendingStoreIds().join(', ') || 'none'}`)
    return 2
  }

  const store = getStore(storeId)
  if (store === undefined) {
    console.error(`unknown store: ${storeId}`)
    return 2
  }

  const nameFlag = rest.indexOf('--name')
  const pageFlag = rest.indexOf('--page')
  const name =
    nameFlag >= 0 ? (rest[nameFlag + 1] ?? 'default') : query.replace(/[^a-z0-9]+/gi, '-').toLowerCase()
  const page = pageFlag >= 0 ? Number.parseInt(rest[pageFlag + 1] ?? '1', 10) : 1

  const { config, browser, pacer } = createRuntime()

  try {
    console.log(`fetching ${store.id} page ${page} for "${query}"...`)
    const result = await fetchStorePage(store, { query, page }, { browser, pacer })

    console.log(
      `transport=${result.transportUsed} status=${result.capture.status} ` +
        `verdict=${result.parse.verdict.status} products=${result.parse.products.length}`,
    )
    for (const line of result.parse.diagnostics) console.log(`  ${line}`)

    if (result.parse.verdict.status !== 'ok') {
      console.error(
        `\nrefusing to write a fixture from a ${result.parse.verdict.status} capture: ` +
          `${result.parse.verdict.reason ?? ''} ${result.parse.verdict.detail ?? ''}`,
      )
      console.error('fix the adapter first — a golden that encodes a failure is worse than none.')
      return 1
    }

    const captureFile = await writeCapture(config.fixturesDir, store.id, name, result.capture)
    const golden = makeGolden(store.id, result.capture, result.parse)
    const goldenFile = await writeGolden(config.fixturesDir, store.id, name, golden)

    console.log(`\nwrote ${captureFile}`)
    console.log(`wrote ${goldenFile}`)
    console.log('\nsample:')
    for (const p of result.parse.products.slice(0, 3)) {
      console.log(`  ${p.priceBrl.toFixed(2).padStart(10)}  ${p.title.slice(0, 70)}`)
    }
    return 0
  } finally {
    await browser.close()
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
