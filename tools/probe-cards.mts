/**
 * Final authoring pass: dump one real result card per store, so an adapter's selectors
 * are copied off live markup instead of guessed.
 *
 * Run: pnpm exec tsx tools/probe-cards.mts [storeId ...]
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'
const slug = QUERY.replace(/\s+/g, '-')

const TARGETS: Array<{ id: string; url: string; wait: number; scroll: number }> = [
  { id: 'casasbahia', url: `https://www.casasbahia.com.br/busca/${slug}`, wait: 12_000, scroll: 3 },
  { id: 'aliexpress', url: `https://pt.aliexpress.com/w/wholesale-${slug}.html`, wait: 8_000, scroll: 3 },
  { id: 'shopee', url: `https://shopee.com.br/search?keyword=${encodeURIComponent(QUERY)}`, wait: 9_000, scroll: 4 },
]

const mod: any = await import('patchright')
const chromium = mod.chromium

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const targets = wanted.length > 0 ? TARGETS.filter((t) => wanted.includes(t.id)) : TARGETS

for (const target of targets) {
  const dir = await mkdtemp(join(tmpdir(), `cards-${target.id}-`))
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
    const res = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForTimeout(target.wait)
    for (let i = 0; i < target.scroll; i += 1) {
      await page.mouse.wheel(0, 2000)
      await page.waitForTimeout(1_500)
    }
    await page.mouse.wheel(0, -6000)
    await page.waitForTimeout(1_000)

    const html = await page.content()
    await writeFile(join(OUT, `${target.id}.html`), html, 'utf8')
    const priceCount = (html.match(/R\$/g) ?? []).length
    console.log(`\n### ${target.id}  status=${res?.status() ?? 0}  ${html.length} bytes  R$×${priceCount}`)
    console.log(`  final: ${page.url()}`)

    // Embedded JSON first: it beats selectors when the store ships it.
    const scripts: Array<{ id: string; bytes: number }> = await page.evaluate(() =>
      Array.from(document.querySelectorAll('script'))
        .filter((s) => (s.textContent ?? '').length > 5000)
        .map((s) => ({ id: s.id || (s.getAttribute('type') ?? 'inline'), bytes: (s.textContent ?? '').length }))
        .slice(0, 10),
    )
    console.log(`  big scripts: ${scripts.map((s) => `${s.id}(${s.bytes})`).join(', ') || 'none'}`)

    const ld: string[] = await page.evaluate(() =>
      Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
        .map((s) => (s.textContent ?? '').slice(0, 200)),
    )
    console.log(`  json-ld: ${ld.length}`)
    for (const l of ld.slice(0, 3)) console.log(`    ${l.replace(/\s+/g, ' ').slice(0, 150)}`)

    // The densest repeated container that holds a link and a price is the card.
    const best: { selector: string; count: number; sample: string } | null = await page.evaluate(() => {
      const counts = new Map<string, { n: number; el: Element }>()
      for (const el of Array.from(document.querySelectorAll('li, article, div'))) {
        const text = el.textContent ?? ''
        if (el.querySelector('a[href]') === null || !/R\$\s*\d/.test(text)) continue
        if (text.length > 700 || text.length < 20) continue
        const testId = el.getAttribute('data-testid')
        const cls = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2)
        const key =
          testId !== null
            ? `${el.tagName.toLowerCase()}[data-testid="${testId}"]`
            : cls.length > 0
              ? `${el.tagName.toLowerCase()}.${cls.join('.')}`
              : el.tagName.toLowerCase()
        const prev = counts.get(key)
        if (prev === undefined) counts.set(key, { n: 1, el })
        else prev.n += 1
      }
      const ranked = [...counts.entries()].filter(([, v]) => v.n >= 5).sort((a, b) => b[1].n - a[1].n)
      const top = ranked[0]
      if (top === undefined) return null
      return { selector: top[0], count: top[1].n, sample: top[1].el.outerHTML.slice(0, 4000) }
    })

    if (best === null) {
      console.log('  no repeated card container found')
    } else {
      console.log(`  card: ${best.selector}  (${best.count})`)
      await writeFile(join(OUT, `${target.id}-card.html`), best.sample, 'utf8')
      console.log(`  sample card written to ${target.id}-card.html`)
    }
  } catch (err) {
    console.log(`\n### ${target.id} FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await context.close().catch(() => {})
  }
}
