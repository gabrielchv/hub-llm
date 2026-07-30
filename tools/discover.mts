/**
 * Authoring-time discovery only. Dumps a real page and reports where product arrays
 * live, so adapters can declare exact paths instead of guessing at runtime.
 */
import { writeFile } from 'node:fs/promises'

const SCRATCH = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'

const NAME_KEYS = ['name', 'title', 'productName', 'product_name', 'nome']
const PRICE_KEYS = ['price', 'bestPrice', 'sellingPrice', 'salePrice', 'priceValue', 'preco', 'finalPrice', 'price_brl']

function findProductArrays(root: unknown, path = '', out: Array<{ path: string; count: number; keys: string[] }> = [], depth = 0): typeof out {
  if (depth > 12 || root === null || typeof root !== 'object') return out
  if (Array.isArray(root)) {
    const objs = root.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[]
    if (objs.length >= 3) {
      const first = objs[0]!
      const keys = Object.keys(first)
      const hasName = NAME_KEYS.some((k) => k in first)
      const hasPrice = PRICE_KEYS.some((k) => k in first) || keys.some((k) => /price|preco/i.test(k))
      if (hasName && hasPrice) out.push({ path, count: objs.length, keys: keys.slice(0, 24) })
    }
    root.slice(0, 4).forEach((v, i) => findProductArrays(v, `${path}[${i}]`, out, depth + 1))
    return out
  }
  for (const [k, v] of Object.entries(root as Record<string, unknown>)) {
    findProductArrays(v, path === '' ? k : `${path}.${k}`, out, depth + 1)
  }
  return out
}

const url = process.argv[2]!
const slug = process.argv[3]!
const scroll = process.argv.includes('--scroll')

const mod: any = await import('patchright').catch(() => import('playwright'))
const chromium = mod.chromium ?? mod.default?.chromium

const headed = process.argv.includes('--headed')
const ctx = await chromium.launchPersistentContext(`${SCRATCH}/probe-profile`, {
  headless: !headed,
  locale: 'pt-BR',
  timezoneId: 'America/Sao_Paulo',
  viewport: headed ? null : { width: 1366, height: 900 },
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}),
})
const browser = ctx
await ctx.route('**/*', async (route: any) => {
  const t = route.request().resourceType()
  if (t === 'image' || t === 'media' || t === 'font') return route.abort()
  return route.continue()
})
const page = ctx.pages()[0] ?? (await ctx.newPage())

let status: number | null = null
try {
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
  status = res?.status() ?? null
  await page.waitForTimeout(3500)
  if (scroll) {
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, 1600)
      await page.waitForTimeout(900)
    }
  }
} catch (e) {
  console.log('NAV ERROR', (e as Error).message)
}

const html = await page.content()
await writeFile(`${SCRATCH}/${slug}.html`, html, 'utf8')

console.log('=== ', slug, ' status=', status, ' bytes=', html.length, ' finalUrl=', page.url())
console.log('title:', (await page.title()).slice(0, 90))

// __NEXT_DATA__ / ld+json presence
const nextData = await page.evaluate(() => {
  const el = document.querySelector('script#__NEXT_DATA__')
  return el ? el.textContent : null
})
console.log('__NEXT_DATA__:', nextData ? `${nextData.length} bytes` : 'absent')
if (nextData) {
  try {
    const found = findProductArrays(JSON.parse(nextData))
    console.log('  candidate arrays:')
    for (const f of found.slice(0, 6)) console.log('   -', f.path, `(${f.count})`, f.keys.join(','))
  } catch (e) { console.log('  parse failed', (e as Error).message) }
}

const ld = await page.evaluate(() =>
  [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => s.textContent?.slice(0, 200)),
)
console.log('ld+json blocks:', ld.length)
for (const l of ld.slice(0, 3)) console.log('   -', (l ?? '').replace(/\s+/g, ' ').slice(0, 160))

// Global JS state objects worth declaring
const globals = await page.evaluate(() => {
  const interesting: Record<string, string> = {}
  for (const k of Object.keys(window as any)) {
    if (/^(runParams|__|_)/.test(k) || /state|initial|apollo|data/i.test(k)) {
      try {
        const v = (window as any)[k]
        if (v && typeof v === 'object') interesting[k] = `object(${Object.keys(v).slice(0, 8).join(',')})`
      } catch {}
    }
  }
  return interesting
})
console.log('window globals:', JSON.stringify(globals).slice(0, 600))

await ctx.close()
