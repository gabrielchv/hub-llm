import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { rawCaptureSchema, type Product, type RawCapture, type StoreId, type Verdict } from '@hub/schema'
import { scrubCapture } from './scrub.js'

/**
 * Fixture storage. A fixture is a scrubbed capture plus the parse output it is
 * expected to produce, both committed. Because readers are pure, replaying the
 * capture is an exact test — and a golden diff is how a silently dropped field
 * becomes visible in review.
 */

export interface Golden {
  storeId: StoreId
  capturedAt: string
  verdict: Verdict
  productCount: number
  /** First few products, enough to catch field regressions without a huge diff. */
  sample: Product[]
}

export interface FixtureFiles {
  captureFile: string
  goldenFile: string
}

export function fixturePaths(root: string, storeId: StoreId, name: string): FixtureFiles {
  return {
    captureFile: join(root, storeId, `${name}.capture.json`),
    goldenFile: join(root, storeId, `${name}.golden.json`),
  }
}

export async function writeCapture(
  root: string,
  storeId: StoreId,
  name: string,
  capture: RawCapture,
): Promise<string> {
  const { captureFile } = fixturePaths(root, storeId, name)
  await mkdir(dirname(captureFile), { recursive: true })
  await writeFile(captureFile, JSON.stringify(scrubCapture(capture), null, 2), 'utf8')
  return captureFile
}

export async function writeGolden(
  root: string,
  storeId: StoreId,
  name: string,
  golden: Golden,
): Promise<string> {
  const { goldenFile } = fixturePaths(root, storeId, name)
  await mkdir(dirname(goldenFile), { recursive: true })
  await writeFile(goldenFile, JSON.stringify(golden, null, 2), 'utf8')
  return goldenFile
}

export async function readCaptureFile(path: string): Promise<RawCapture> {
  const text = await readFile(path, 'utf8')
  return rawCaptureSchema.parse(JSON.parse(text))
}

export async function readGoldenFile(path: string): Promise<Golden> {
  const text = await readFile(path, 'utf8')
  return JSON.parse(text) as Golden
}

/** Every fixture on disk, so the golden test suite can be generated from the tree. */
export async function listFixtures(
  root: string,
): Promise<Array<{ storeId: StoreId; name: string } & FixtureFiles>> {
  const out: Array<{ storeId: StoreId; name: string } & FixtureFiles> = []
  let stores: string[]
  try {
    stores = await readdir(root)
  } catch {
    return out
  }
  for (const storeId of stores) {
    let files: string[]
    try {
      files = await readdir(join(root, storeId))
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.capture.json')) continue
      const name = file.replace(/\.capture\.json$/, '')
      out.push({
        storeId: storeId as StoreId,
        name,
        ...fixturePaths(root, storeId as StoreId, name),
      })
    }
  }
  return out.sort((a, b) => (a.storeId + a.name).localeCompare(b.storeId + b.name))
}

/** Golden built from a parse result: verdict, count, and a bounded product sample. */
export function makeGolden(
  storeId: StoreId,
  capture: RawCapture,
  parse: { products: Product[]; verdict: Verdict },
  sampleSize = 3,
): Golden {
  return {
    storeId,
    capturedAt: capture.capturedAt,
    verdict: parse.verdict,
    productCount: parse.products.length,
    sample: parse.products.slice(0, sampleSize),
  }
}
