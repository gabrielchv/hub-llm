/**
 * pnpm fixtures:regold [store...]
 *
 * Recompute goldens from the committed captures, without touching the network.
 *
 * This is how an intentional parser change is accepted: the diff in the golden files is
 * the review artefact. Nothing here refetches, so a golden can never quietly absorb a
 * change in what a store returned today.
 */
import { loadConfig } from '@hub/config'
import { getStore, readCapture } from '@hub/stores'
import { listFixtures, makeGolden, readCaptureFile, readGoldenFile, writeGolden } from '@hub/scrape'

async function main(): Promise<number> {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'))
  const config = loadConfig()
  const fixtures = await listFixtures(config.fixturesDir)

  if (fixtures.length === 0) {
    console.error(`no fixtures under ${config.fixturesDir}`)
    return 1
  }

  let changed = 0
  for (const fixture of fixtures) {
    if (only.length > 0 && !only.includes(fixture.storeId)) continue
    const store = getStore(fixture.storeId)
    if (store === undefined) {
      console.log(`${fixture.storeId}/${fixture.name}: no adapter, skipped`)
      continue
    }

    const capture = await readCaptureFile(fixture.captureFile)
    const parse = readCapture(store, capture)
    const before = await readGoldenFile(fixture.goldenFile).catch(() => null)
    const after = makeGolden(store.id, capture, parse)

    const delta =
      before === null
        ? 'new'
        : before.productCount === after.productCount && before.verdict.status === after.verdict.status
          ? 'unchanged'
          : `${before.productCount} -> ${after.productCount} products, ` +
            `${before.verdict.status} -> ${after.verdict.status}`

    if (delta === 'unchanged') {
      console.log(`${fixture.storeId}/${fixture.name}: unchanged (${after.productCount})`)
      continue
    }

    await writeGolden(config.fixturesDir, store.id, fixture.name, after)
    changed += 1
    console.log(`${fixture.storeId}/${fixture.name}: ${delta}`)
  }

  console.log(`\n${changed} golden(s) rewritten — review the diff before committing`)
  return 0
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
