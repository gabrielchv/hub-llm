/**
 * Same launch config, two profiles: the app's persistent one and an empty one.
 *
 * Run: pnpm exec tsx tools/profile-vs-fresh.mts centauro
 */
import { chromium } from 'patchright'
import { cp, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const store = process.argv[2] ?? 'centauro'
const URLS: Record<string, string> = {
  centauro: 'https://www.centauro.com.br/busca?q=tenis%20vans',
  olx: 'https://www.olx.com.br/brasil?q=tenis%20vans',
}
const url = URLS[store] ?? URLS['centauro']!
const CHROME = process.env['CHROME_PATH']

async function probe(label: string, userDataDir: string): Promise<void> {
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args: ['--window-size=1366,900', '--mute-audio'],
    ...(CHROME ? { executablePath: CHROME } : {}),
  })
  try {
    const before = await context.cookies()
    const page = await context.newPage()
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    console.log(
      `${label.padEnd(18)} status=${res?.status() ?? 0} cookies_before=${before.length} ` +
        `bytes=${(await page.content()).length}`,
    )
  } catch (err) {
    console.log(`${label.padEnd(18)} error: ${err instanceof Error ? err.message.split('\n')[0] : err}`)
  } finally {
    await context.close().catch(() => {})
  }
}

// Copy rather than open the live profile: the worker may hold its lock.
const copy = join(await mkdtemp(join(tmpdir(), 'profcopy-')), store)
await cp(join('profiles', store), copy, { recursive: true })

await probe('app profile', copy)
await probe('fresh profile', await mkdtemp(join(tmpdir(), 'fresh-')))
