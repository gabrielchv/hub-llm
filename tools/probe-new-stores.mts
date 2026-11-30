/**
 * Authoring-time discovery for the five unimplemented stores.
 *
 * Reports, per store: the status the search URL really returns, whether products ship
 * as embedded JSON (and at which path), whether JSON-LD is present, and which repeated
 * DOM containers look like result cards. Nothing here runs at request time — its output
 * is what lets an adapter declare an exact path instead of guessing.
 *
 * Run: pnpm exec tsx tools/probe-new-stores.mts [storeId ...]
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'

const NAME_KEYS = ['name', 'title', 'productName', 'product_name', 'nome', 'productTitle']
const PRICE_KEYS = ['price', 'bestPrice', 'sellingPrice', 'salePrice', 'priceValue', 'preco', 'finalPrice', 'bestPriceFormated']

const TARGETS: Array<{ id: string; url: (q: string) => string; scroll?: boolean }> = [
  { id: 'magalu', url: (q) => `https://www.magazineluiza.com.br/busca/${encodeURIComponent(q)}/` },
  { id: 'casasbahia', url: (q) => `https://www.casasbahia.com.br/${encodeURIComponent(q).replace(/%20/g, '-')}/b` },
  { id: 'netshoes', url: (q) => `https://www.netshoes.com.br/busca?nsCat=Natural&q=${encodeURIComponent(q)}` },
  { id: 'aliexpress', url: (q) => `https://pt.aliexpress.com/w/wholesale-${encodeURIComponent(q).replace(/%20/g, '-')}.html` },
  { id: 'shopee', url: (q) => `https://shopee.com.br/search?keyword=${encodeURIComponent(q)}`, scroll: true },
]

function findProductArrays(
  root: unknown,
  path = '',
  out: Array<{ path: string; count: number; keys: string[] }> = [],
  depth = 0,
): typeof out {
  if (depth > 12 || root === null || typeof root !== 'object' || out.length > 40) return out
  if (Array.isArray(root)) {
    const objs = root.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Array<Record<string, unknown>>
    if (objs.length >= 3) {
      const first = objs[0]!
      const keys = Object.keys(first)
      const hasName = NAME_KEYS.some((k) => k in first)
      const hasPrice = PRICE_KEYS.some((k) => k in first) || keys.some((k) => /price|preco/i.test(k))
      if (hasName && hasPrice) out.push({ path, count: objs.length, keys: keys.slice(0, 26) })
    }
    root.slice(0, 4).forEach((v, i) => findProductArrays(v, `${path}[${i}]`, out, depth + 1))
    return out
  }
  for (const [k, v] of Object.entries(root as Record<string, unknown>)) {
    findProductArrays(v, path === '' ? k : `${path}.${k}`, out, depth + 1)
  }
  return out
}

const mod: any = await import('patchright')
const chromium = mod.chromium

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const targets = wanted.length > 0 ? TARGETS.filter((t) => wanted.includes(t.id)) : TARGETS

for (const target of targets) {
  const dir = await mkdtemp(join(tmpdir(), `probe-${target.id}-`))
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args: ['--window-size=1366,900', '--mute-audio', '--blink-settings=imagesEnabled=false'],
    ...(process.env['CHROME_PATH'] ? { executablePath: process.env['CHROME_PATH'] } : {}),
  })

  try {
    const page = await context.newPage()
    const url = target.url(QUERY)
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    const status = res?.status() ?? 0

    // Give client-rendered grids a chance; scroll the ones that lazy-load.
    await page.waitForTimeout(4_000)
    if (target.scroll === true) {
      for (let i = 0; i < 4; i += 1) {
        await page.mouse.wheel(0, 2200)
        await page.waitForTimeout(1_200)
      }
    }

    const html = await page.content()
    await writeFile(join(OUT, `${target.id}.html`), html, 'utf8')

    const report: string[] = [`\n### ${target.id}  status=${status}  bytes=${html.length}`, `url: ${url}`, `final: ${page.url()}`]

    // Embedded JSON blobs, by script id.
    const blobs: Array<{ id: string; text: string }> = await page.evaluate(() => {
      const found: Array<{ id: string; text: string }> = []
      for (const s of Array.from(document.querySelectorAll('script'))) {
        const text = s.textContent ?? ''
        if (text.length < 500) continue
        const id = s.id || (s.getAttribute('type') ?? 'inline')
        found.push({ id, text: text.slice(0, 3_000_000) })
      }
      return found
    })

    for (const blob of blobs) {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(blob.text)
      } catch {
        // Assignment form: window.__X__ = {...};
        const m = blob.text.match(/=\s*(\{[\s\S]*\})\s*;?\s*$/)
        if (m !== null) {
          try {
            parsed = JSON.parse(m[1]!)
          } catch {
            continue
          }
        }
      }
      if (parsed === null) continue
      const arrays = findProductArrays(parsed)
      if (arrays.length === 0) continue
      report.push(`  embedded JSON in <script id="${blob.id}">:`)
      for (const a of arrays.slice(0, 6)) {
        report.push(`    ${a.path}  (${a.count} items)`)
        report.push(`      keys: ${a.keys.join(', ')}`)
      }
    }

    // JSON-LD.
    const ld: number = await page.evaluate(
      () => document.querySelectorAll('script[type="application/ld+json"]').length,
    )
    report.push(`  json-ld scripts: ${ld}`)

    // Repeated DOM containers that carry both a link and something price-shaped.
    const cards: Array<{ selector: string; count: number }> = await page.evaluate(() => {
      const counts = new Map<string, number>()
      for (const el of Array.from(document.querySelectorAll('li, article, div'))) {
        const hasLink = el.querySelector('a[href]') !== null
        const text = el.textContent ?? ''
        if (!hasLink || !/R\$\s*\d/.test(text) || text.length > 900) continue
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
        .slice(0, 12)
        .map(([selector, count]) => ({ selector, count }))
    })
    report.push('  card candidates:')
    for (const c of cards) report.push(`    ${String(c.count).padStart(3)}  ${c.selector}`)

    console.log(report.join('\n'))
  } catch (err) {
    console.log(`\n### ${target.id}  FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await context.close().catch(() => {})
  }
}
