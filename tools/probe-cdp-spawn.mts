/**
 * Can the stack get real-Chrome results without the user keeping a browser open?
 *
 * Attaching to the user's own Chrome proved the block is the automation surface, not the
 * IP: Magalu, Netshoes, Centauro and OLX all load there and all deny a Playwright-launched
 * browser. But depending on a human-started browser is not a design.
 *
 * So spawn Chrome the way a desktop launcher does — bare subprocess, no Playwright flags,
 * just a debugging port and a profile — and attach to that. If this works it is the shape
 * BrowserPool should use.
 *
 * Run: pnpm exec tsx tools/probe-cdp-spawn.mts
 */
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const CHROME = process.env['CHROME_PATH']
if (CHROME === undefined) throw new Error('CHROME_PATH must point at a real Chrome binary')

const PORT = 9333
const PROFILE = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad/cdp-profile'

const TARGETS: Array<{ id: string; url: string }> = [
  { id: 'magalu', url: 'https://www.magazineluiza.com.br/busca/tenis+vans/' },
  { id: 'netshoes', url: 'https://www.netshoes.com.br/busca?q=tenis+vans' },
  { id: 'casasbahia', url: 'https://www.casasbahia.com.br/tenis-vans/b' },
  { id: 'casasbahia2', url: 'https://www.casasbahia.com.br/busca/tenis%20vans' },
  { id: 'centauro', url: 'https://www.centauro.com.br/busca?q=tenis%20vans' },
  { id: 'aliexpress', url: 'https://pt.aliexpress.com/w/wholesale-tenis-vans.html' },
  { id: 'shopee', url: 'https://shopee.com.br/search?keyword=tenis%20vans' },
]

function verdictOf(html: string, prices: number): string {
  // Order matters: a real results page can mention an Akamai CDN host in passing, so
  // "has prices" outranks any denial marker.
  if (prices > 10) return 'OK'
  if (/Nenhum produto encontrado|não encontramos/i.test(html)) return 'empty result set'
  if (/akamai-bot|edgesuite\.net|customdeny|Access Denied/i.test(html)) return 'akamai denial'
  if (/N[ãa]o é poss[íi]vel acessar a p[áa]gina|Ops! Algo deu errado/i.test(html)) return 'akamai denial'
  if (html.length < 20_000) return `thin body (${html.length} bytes)`
  return 'rendered but no prices'
}

await mkdir(PROFILE, { recursive: true })

// No --disable-blink-features, no --enable-automation, no --remote-debugging-pipe.
// Exactly what a desktop shortcut passes, plus the port.
const child = spawn(
  CHROME,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1366,900',
    '--lang=pt-BR',
    'about:blank',
  ],
  { stdio: 'ignore', detached: false },
)

const mod: any = await import('patchright')
const chromium = mod.chromium

// Wait for the port rather than guessing at a sleep.
let browser: any = null
for (let i = 0; i < 40; i += 1) {
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)
    break
  } catch {
    await new Promise((r) => setTimeout(r, 500))
  }
}
if (browser === null) {
  child.kill()
  throw new Error('Chrome never opened the debugging port')
}

try {
  const context = browser.contexts()[0]
  const page = await context.newPage()
  console.log(`spawned Chrome on :${PORT}, profile ${PROFILE}\n`)

  for (const target of TARGETS) {
    try {
      const res = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForTimeout(7_000)
      const html = await page.content()
      const prices = (html.match(/R\$/g) ?? []).length
      console.log(
        `${target.id.padEnd(12)} ${String(res?.status() ?? 0).padEnd(4)} ` +
          `${String(html.length).padStart(7)} bytes  R$×${String(prices).padStart(4)}  ${verdictOf(html, prices)}`,
      )
    } catch (err) {
      console.log(`${target.id.padEnd(12)} FAILED: ${err instanceof Error ? err.message.split('\n')[0] : err}`)
    }
  }
} finally {
  await browser.close().catch(() => undefined)
  child.kill()
}
