/**
 * The decisive experiment: does the block follow the *profile* or the *automation*?
 *
 * Every probe so far launched its own Chrome with a throwaway profile and got an Akamai
 * denial from Magalu, Netshoes and Casas Bahia — while the same machine, same residential
 * IP, reaches those pages by hand. Two variables were confounded in that setup: a cold
 * profile, and a browser launched under automation flags.
 *
 * This attaches over CDP to a Chrome the user already started normally, so both variables
 * flip at once. If the pages load here, the fix is to drive a real browser rather than to
 * write cleverer adapters.
 *
 * Opens its own tab and closes it; existing tabs are left alone.
 *
 * Run: pnpm exec tsx tools/probe-cdp-attach.mts [--keep]
 */
const ENDPOINT = process.env['CDP_ENDPOINT'] ?? 'http://127.0.0.1:9222'

const TARGETS: Array<{ id: string; url: string }> = [
  { id: 'magalu', url: 'https://www.magazineluiza.com.br/busca/tenis+vans/' },
  { id: 'netshoes', url: 'https://www.netshoes.com.br/busca?q=tenis+vans' },
  { id: 'casasbahia', url: 'https://www.casasbahia.com.br/busca/tenis%20vans' },
  { id: 'centauro', url: 'https://www.centauro.com.br/busca?q=tenis%20vans' },
  { id: 'olx', url: 'https://www.olx.com.br/brasil?q=tenis%20vans' },
]

function denialOf(html: string): string | null {
  if (/akamai-bot|edgesuite\.net|customdeny|Access Denied/i.test(html)) return 'akamai'
  if (/N[ãa]o é poss[íi]vel acessar a p[áa]gina/i.test(html)) return 'akamai (magalu)'
  if (/Ops! Algo deu errado/i.test(html)) return 'akamai (casasbahia)'
  if (/Nenhum produto encontrado/i.test(html)) return 'empty result set'
  if (html.length < 20_000) return `thin body (${html.length} bytes)`
  return null
}

const mod: any = await import('patchright')
const chromium = mod.chromium

const browser = await chromium.connectOverCDP(ENDPOINT)
const context = browser.contexts()[0]
if (context === undefined) throw new Error('no browser context over CDP')

console.log(`attached to ${ENDPOINT}; ${context.pages().length} tab(s) already open`)

const page = await context.newPage()
try {
  for (const target of TARGETS) {
    try {
      const res = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForTimeout(6_000)
      const html = await page.content()
      const prices = (html.match(/R\$/g) ?? []).length
      console.log(
        `${target.id.padEnd(11)} ${String(res?.status() ?? 0).padEnd(4)} ` +
          `${String(html.length).padStart(7)} bytes  R$×${String(prices).padStart(3)}  ` +
          `${denialOf(html) ?? 'OK'}`,
      )
    } catch (err) {
      console.log(`${target.id.padEnd(11)} FAILED: ${err instanceof Error ? err.message.split('\n')[0] : err}`)
    }
  }
} finally {
  if (!process.argv.includes('--keep')) await page.close().catch(() => undefined)
  // Disconnect only. Closing the browser would kill the user's session.
  await browser.close().catch(() => undefined)
}
