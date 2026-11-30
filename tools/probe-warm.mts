/**
 * Second-pass discovery for the stores that denied a cold search URL.
 *
 * Magalu, Casas Bahia and Netshoes all sit behind Akamai and answer a cold search URL
 * with a denial page served as HTTP 200. A browser that lands on the homepage first,
 * waits, and then navigates to the search is doing what a shopper does — and it is the
 * warm-context behaviour BrowserPool already has for other reasons.
 *
 * Also tries more than one search URL shape per store, since the wrong shape is
 * indistinguishable from a block once the answer is a 200 denial page.
 *
 * Run: pnpm exec tsx tools/probe-warm.mts [storeId ...]
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'
const slug = QUERY.replace(/\s+/g, '-')
const plus = QUERY.replace(/\s+/g, '+')

const TARGETS: Array<{ id: string; home: string; urls: string[] }> = [
  {
    id: 'magalu',
    home: 'https://www.magazineluiza.com.br/',
    urls: [
      `https://www.magazineluiza.com.br/busca/${encodeURIComponent(QUERY)}/`,
      `https://www.magazineluiza.com.br/busca/${slug}/`,
    ],
  },
  {
    id: 'casasbahia',
    home: 'https://www.casasbahia.com.br/',
    urls: [
      `https://www.casasbahia.com.br/${slug}/b`,
      `https://www.casasbahia.com.br/busca/${slug}`,
      `https://www.casasbahia.com.br/busca?q=${plus}`,
    ],
  },
  {
    id: 'netshoes',
    home: 'https://www.netshoes.com.br/',
    urls: [
      `https://www.netshoes.com.br/busca?q=${plus}`,
      `https://www.netshoes.com.br/busca/${slug}`,
      `https://www.netshoes.com.br/lista?q=${plus}`,
    ],
  },
]

/** Akamai and friends answer 200 with a denial page; the status alone tells you nothing. */
function denialOf(html: string): string | null {
  if (/akamai-bot|edgesuite\.net|customdeny|Access Denied/i.test(html)) return 'akamai'
  if (/N[ãa]o é poss[íi]vel acessar a p[áa]gina/i.test(html)) return 'akamai (magalu page)'
  if (/Ops! Algo deu errado/i.test(html)) return 'akamai (casasbahia page)'
  if (/cf-browser-verification|Just a moment/i.test(html)) return 'cloudflare'
  if (html.length < 20_000) return `thin body (${html.length} bytes)`
  return null
}

const mod: any = await import('patchright')
const chromium = mod.chromium

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const targets = wanted.length > 0 ? TARGETS.filter((t) => wanted.includes(t.id)) : TARGETS

for (const target of targets) {
  const dir = await mkdtemp(join(tmpdir(), `warm-${target.id}-`))
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args: ['--window-size=1366,900', '--mute-audio'],
    ...(process.env['CHROME_PATH'] ? { executablePath: process.env['CHROME_PATH'] } : {}),
  })

  try {
    const page = await context.newPage()
    const homeRes = await page.goto(target.home, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    const homeHtml = await page.content()
    console.log(
      `\n### ${target.id}\n  home  ${homeRes?.status() ?? 0}  ${homeHtml.length} bytes  ${denialOf(homeHtml) ?? 'ok'}`,
    )
    // Let the WAF's own JS run and set its clearance cookie.
    await page.waitForTimeout(6_000)

    for (const url of target.urls) {
      try {
        const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        await page.waitForTimeout(4_000)
        const html = await page.content()
        const denial = denialOf(html)
        const priceCount = (html.match(/R\$/g) ?? []).length
        console.log(
          `  search ${res?.status() ?? 0}  ${String(html.length).padStart(7)} bytes  ` +
            `R$×${String(priceCount).padStart(3)}  ${denial ?? 'ok'}  ${url}`,
        )
        if (denial === null && priceCount > 10) {
          await writeFile(join(OUT, `${target.id}.html`), html, 'utf8')
          const ld: number = await page.evaluate(
            () => document.querySelectorAll('script[type="application/ld+json"]').length,
          )
          const scripts: string[] = await page.evaluate(() =>
            Array.from(document.querySelectorAll('script[id]'))
              .filter((s) => (s.textContent ?? '').length > 1000)
              .map((s) => `${s.id} (${(s.textContent ?? '').length} bytes)`),
          )
          const cards: Array<{ selector: string; count: number }> = await page.evaluate(() => {
            const counts = new Map<string, number>()
            for (const el of Array.from(document.querySelectorAll('li, article, div'))) {
              const text = el.textContent ?? ''
              if (el.querySelector('a[href]') === null || !/R\$\s*\d/.test(text) || text.length > 900) continue
              const testId = el.getAttribute('data-testid')
              const cls = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2)
              const key =
                testId !== null
                  ? `${el.tagName.toLowerCase()}[data-testid="${testId}"]`
                  : cls.length > 0
                    ? `${el.tagName.toLowerCase()}.${cls.join('.')}`
                    : el.tagName.toLowerCase()
              counts.set(key, (counts.get(key) ?? 0) + 1)
            }
            return [...counts.entries()]
              .filter(([, n]) => n >= 5)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 10)
              .map(([selector, count]) => ({ selector, count }))
          })
          console.log(`    json-ld: ${ld}  scripts: ${scripts.join(', ') || 'none'}`)
          for (const c of cards) console.log(`    ${String(c.count).padStart(3)}  ${c.selector}`)
          break
        }
      } catch (err) {
        console.log(`  search FAILED ${url}: ${err instanceof Error ? err.message.split('\n')[0] : err}`)
      }
    }
  } catch (err) {
    console.log(`\n### ${target.id} FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await context.close().catch(() => {})
  }
}
