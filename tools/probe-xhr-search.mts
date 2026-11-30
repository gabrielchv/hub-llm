/**
 * Discovery of last resort for the Akamai-gated stores.
 *
 * Magalu, Casas Bahia and Netshoes serve their homepage happily and deny a directly
 * navigated /busca/ URL — warm profile or not. So drive the store the way a shopper
 * does: land on the homepage, type into its own search box, press Enter, and record
 * every response that comes back carrying product-shaped JSON. Whatever the page calls
 * is an endpoint the adapter can call too.
 *
 * Run: pnpm exec tsx tools/probe-xhr-search.mts [storeId ...]
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'

const TARGETS: Array<{ id: string; home: string; box: string[] }> = [
  {
    id: 'magalu',
    home: 'https://www.magazineluiza.com.br/',
    box: ['input[type="search"]', 'input[data-testid="input-search"]', 'input[placeholder*="usca"]'],
  },
  {
    id: 'casasbahia',
    home: 'https://www.casasbahia.com.br/',
    box: ['input[type="search"]', 'input[placeholder*="usca"]', 'input[name="q"]'],
  },
  {
    id: 'netshoes',
    home: 'https://www.netshoes.com.br/',
    box: ['input[type="search"]', 'input[placeholder*="usca"]', 'input[name="q"]'],
  },
]

const PRODUCTISH = /"(price|bestPrice|sellingPrice|salePrice|preco|priceValue)"/i

const mod: any = await import('patchright')
const chromium = mod.chromium

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const targets = wanted.length > 0 ? TARGETS.filter((t) => wanted.includes(t.id)) : TARGETS

for (const target of targets) {
  const dir = await mkdtemp(join(tmpdir(), `xhr-${target.id}-`))
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args: ['--window-size=1366,900', '--mute-audio'],
    ...(process.env['CHROME_PATH'] ? { executablePath: process.env['CHROME_PATH'] } : {}),
  })

  const hits: Array<{ url: string; status: number; bytes: number; sample: string }> = []

  try {
    const page = await context.newPage()

    page.on('response', (res: any) => {
      const url = res.url()
      const type = (res.headers()['content-type'] ?? '').toLowerCase()
      if (!type.includes('json')) return
      void res
        .text()
        .then((body: string) => {
          if (body.length < 400 || !PRODUCTISH.test(body)) return
          hits.push({ url, status: res.status(), bytes: body.length, sample: body.slice(0, 400) })
        })
        .catch(() => undefined)
    })

    console.log(`\n### ${target.id}`)
    await page.goto(target.home, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForTimeout(5_000)

    let typed = false
    for (const selector of target.box) {
      const box = page.locator(selector).first()
      if ((await box.count()) === 0) continue
      try {
        await box.click({ timeout: 5_000 })
        // Typed, not filled: a value set instantly is not a shopper, and these sites watch.
        await box.type(QUERY, { delay: 90 })
        await page.waitForTimeout(1_200)
        await box.press('Enter')
        typed = true
        console.log(`  typed into ${selector}`)
        break
      } catch {
        /* try the next candidate selector */
      }
    }
    if (!typed) {
      console.log('  no usable search box found')
      continue
    }

    await page.waitForTimeout(9_000)
    const html = await page.content()
    const priceCount = (html.match(/R\$/g) ?? []).length
    console.log(`  landed: ${page.url()}`)
    console.log(`  page: ${html.length} bytes, R$×${priceCount}`)

    if (priceCount > 10) {
      await writeFile(join(OUT, `${target.id}.html`), html, 'utf8')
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
      const ld: number = await page.evaluate(
        () => document.querySelectorAll('script[type="application/ld+json"]').length,
      )
      const scripts: string[] = await page.evaluate(() =>
        Array.from(document.querySelectorAll('script[id]'))
          .filter((s) => (s.textContent ?? '').length > 1000)
          .map((s) => `${s.id} (${(s.textContent ?? '').length})`),
      )
      console.log(`  json-ld: ${ld}  scripts: ${scripts.join(', ') || 'none'}`)
      for (const c of cards) console.log(`    ${String(c.count).padStart(3)}  ${c.selector}`)
    }

    console.log(`  product-shaped JSON responses: ${hits.length}`)
    for (const h of hits.slice(0, 8)) {
      console.log(`    ${h.status}  ${String(h.bytes).padStart(7)}  ${h.url.slice(0, 160)}`)
    }
    if (hits.length > 0) {
      await writeFile(join(OUT, `${target.id}-xhr.json`), JSON.stringify(hits, null, 2), 'utf8')
    }
  } catch (err) {
    console.log(`  FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await context.close().catch(() => {})
  }
}
