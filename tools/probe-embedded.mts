/**
 * Embedded-product-JSON hunt for AliExpress, Shopee and Casas Bahia.
 *
 * All three render prices as unclassed split spans ("R$" in one, digits in another),
 * which is exactly the markup a selector rule rots on. Every one of them also ships the
 * same products as JSON in the page, so the adapters should read that instead. This
 * finds the path.
 *
 * Casas Bahia is also re-checked with the query encoded rather than hyphenated: its
 * JSON-LD said "Nenhum produto encontrado" for /busca/tenis-vans, which is a wrong URL
 * shape, not a block.
 *
 * Run: pnpm exec tsx tools/probe-embedded.mts [storeId ...]
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'

const NAME_KEYS = ['name', 'title', 'productName', 'product_name', 'nome', 'subject', 'productTitle']

const TARGETS: Array<{ id: string; urls: string[]; wait: number; scroll: number }> = [
  {
    id: 'casasbahia',
    urls: [
      `https://www.casasbahia.com.br/busca/${encodeURIComponent(QUERY)}`,
      `https://www.casasbahia.com.br/busca/${QUERY.replace(/\s+/g, '%20')}`,
    ],
    wait: 12_000,
    scroll: 2,
  },
  {
    id: 'aliexpress',
    urls: [`https://pt.aliexpress.com/w/wholesale-${QUERY.replace(/\s+/g, '-')}.html`],
    wait: 9_000,
    scroll: 3,
  },
  {
    id: 'shopee',
    urls: [`https://shopee.com.br/search?keyword=${encodeURIComponent(QUERY)}`],
    wait: 10_000,
    scroll: 4,
  },
]

function findProductArrays(
  root: unknown,
  path = '',
  out: Array<{ path: string; count: number; keys: string[] }> = [],
  depth = 0,
): typeof out {
  if (depth > 14 || root === null || typeof root !== 'object' || out.length > 30) return out
  if (Array.isArray(root)) {
    const objs = root.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Array<Record<string, unknown>>
    if (objs.length >= 3) {
      const first = objs[0]!
      const keys = Object.keys(first)
      const hasName = NAME_KEYS.some((k) => k in first)
      const hasPrice = keys.some((k) => /price|preco|amount/i.test(k))
      if (hasName && hasPrice) out.push({ path, count: objs.length, keys: keys.slice(0, 30) })
    }
    root.slice(0, 3).forEach((v, i) => findProductArrays(v, `${path}[${i}]`, out, depth + 1))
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
  const dir = await mkdtemp(join(tmpdir(), `emb-${target.id}-`))
  const context = await chromium.launchPersistentContext(dir, {
    headless: false,
    viewport: null,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
    args: ['--window-size=1366,900', '--mute-audio'],
    ...(process.env['CHROME_PATH'] ? { executablePath: process.env['CHROME_PATH'] } : {}),
  })

  // Record product-shaped JSON the page fetches: the API path is the best adapter input.
  const xhr: Array<{ url: string; bytes: number }> = []
  try {
    const page = await context.newPage()
    page.on('response', (res: any) => {
      const url = res.url()
      if (!/json/i.test(res.headers()['content-type'] ?? '')) return
      void res
        .text()
        .then((b: string) => {
          if (b.length > 2000 && /"(price|subject|itemid|productName)"/i.test(b)) {
            xhr.push({ url, bytes: b.length })
          }
        })
        .catch(() => undefined)
    })

    console.log(`\n### ${target.id}`)
    for (const url of target.urls) {
      const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
      await page.waitForTimeout(target.wait)
      for (let i = 0; i < target.scroll; i += 1) {
        await page.mouse.wheel(0, 2000)
        await page.waitForTimeout(1_200)
      }
      const html = await page.content()
      const prices = (html.match(/R\$/g) ?? []).length
      console.log(`  ${res?.status() ?? 0}  ${html.length} bytes  R$×${prices}  ${url}`)
      if (prices < 10) continue

      await writeFile(join(OUT, `${target.id}.html`), html, 'utf8')

      // Every inline script that parses to an object with a product array in it.
      const blobs: Array<{ label: string; text: string }> = await page.evaluate(() =>
        Array.from(document.querySelectorAll('script'))
          .map((s) => ({ label: s.id || s.getAttribute('type') || 'inline', text: s.textContent ?? '' }))
          .filter((b) => b.text.length > 2000),
      )

      for (const blob of blobs) {
        const candidates: unknown[] = []
        try {
          candidates.push(JSON.parse(blob.text))
        } catch {
          // window.X = {...} / var X = {...}
          for (const m of blob.text.matchAll(/[=:]\s*(\{[\s\S]{2000,}?\})\s*[;\n]/g)) {
            try {
              candidates.push(JSON.parse(m[1]!))
            } catch {
              /* not this one */
            }
          }
        }
        for (const parsed of candidates) {
          const arrays = findProductArrays(parsed)
          for (const a of arrays.slice(0, 4)) {
            console.log(`    <script ${blob.label}>  ${a.path}  (${a.count} items)`)
            console.log(`      keys: ${a.keys.join(', ')}`)
          }
        }
      }
      break
    }

    console.log(`  product-shaped XHR: ${xhr.length}`)
    for (const h of xhr.slice(0, 6)) console.log(`    ${String(h.bytes).padStart(8)}  ${h.url.slice(0, 170)}`)
    if (xhr.length > 0) await writeFile(join(OUT, `${target.id}-xhr-urls.txt`), xhr.map((h) => h.url).join('\n'), 'utf8')
  } catch (err) {
    console.log(`  FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await context.close().catch(() => {})
  }
}
