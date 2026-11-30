/**
 * Why does real Chrome pass by hand and 403 under the driver?
 *
 * Isolates the two differences between BrowserPool and a hand-driven Chrome:
 * the automation-flavoured launch args, and the `context.route('**\/*')` image
 * blocker — which Playwright implements over the CDP Fetch domain, and which is
 * itself a detection signal.
 *
 * Run: pnpm exec tsx tools/why-blocked.mts
 */
import { chromium } from 'patchright'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const CHROME = process.env['CHROME_PATH']
const TARGETS = [
  ['centauro', 'https://www.centauro.com.br/busca?q=tenis%20vans'],
  ['olx', 'https://www.olx.com.br/brasil?q=tenis%20vans'],
] as const

const CURRENT_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-features=site-per-process,IsolateOrigins',
  '--js-flags=--max-old-space-size=384',
  '--window-size=1366,900',
  '--mute-audio',
]

// Nothing that advertises automation or disables a real-browser subsystem.
const LEAN_ARGS = ['--window-size=1366,900', '--mute-audio']

type Variant = { name: string; args: string[]; route: boolean; blinkImages?: boolean }

const VARIANTS: Variant[] = [
  { name: 'A current args + route()', args: CURRENT_ARGS, route: true },
  { name: 'B current args, no route', args: CURRENT_ARGS, route: false },
  { name: 'C lean args + route()', args: LEAN_ARGS, route: true },
  { name: 'D lean args, no route', args: LEAN_ARGS, route: false },
  { name: 'E lean args + blink imagesEnabled=false', args: LEAN_ARGS, route: false, blinkImages: true },
]

async function probe(v: Variant, url: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'whyblocked-'))
  const args = v.blinkImages === true ? [...v.args, '--blink-settings=imagesEnabled=false'] : v.args
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args,
    ...(CHROME ? { executablePath: CHROME } : {}),
  })
  try {
    if (v.route) {
      const blocked = new Set(['image', 'media', 'font'])
      await context.route('**/*', async (route) => {
        if (blocked.has(route.request().resourceType())) await route.abort()
        else await route.continue()
      })
    }
    const page = await context.newPage()
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    const status = res?.status() ?? 0
    const body = (await page.content()).length
    return `${status} (${body} bytes)`
  } catch (err) {
    return `error: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`
  } finally {
    await context.close().catch(() => {})
  }
}

for (const v of VARIANTS) {
  const line: string[] = []
  for (const [name, url] of TARGETS) line.push(`${name}=${await probe(v, url)}`)
  console.log(`${v.name.padEnd(40)} ${line.join('  ')}`)
}
