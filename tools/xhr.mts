/**
 * Authoring-time discovery: load a search page in real Chrome and report which XHR
 * responses actually contain the products.
 *
 * This is how apiReplay endpoints get found. Reading __NEXT_DATA__ is not enough —
 * Kabum ships a promotions carousel there and loads real search results over its API,
 * so an adapter built from the embedded blob would answer every query with the same
 * promo items.
 */
import { writeFile } from 'node:fs/promises'

const SCRATCH = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const NAME_KEYS = ['name', 'title', 'productName', 'nome', 'product_name']

function productArrays(root: unknown, path = '', out: Array<{ path: string; count: number; keys: string[]; first: string }> = [], depth = 0) {
  if (depth > 12 || root === null || typeof root !== 'object') return out
  if (Array.isArray(root)) {
    const objs = root.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) as Record<string, unknown>[]
    if (objs.length >= 3) {
      const f = objs[0]!
      const keys = Object.keys(f)
      const hasName = NAME_KEYS.some((k) => k in f)
      const hasPrice = keys.some((k) => /price|preco|valor/i.test(k))
      if (hasName && hasPrice) {
        const nameKey = NAME_KEYS.find((k) => k in f)!
        out.push({ path, count: objs.length, keys: keys.slice(0, 20), first: String(f[nameKey]).slice(0, 70) })
      }
    }
    root.slice(0, 3).forEach((v, i) => productArrays(v, `${path}[${i}]`, out, depth + 1))
    return out
  }
  for (const [k, v] of Object.entries(root as Record<string, unknown>)) {
    productArrays(v, path === '' ? k : `${path}.${k}`, out, depth + 1)
  }
  return out
}

const url = process.argv[2]!
const slug = process.argv[3]!
const scroll = process.argv.includes('--scroll')

const mod: any = await import('patchright')
const ctx = await mod.chromium.launchPersistentContext(`${SCRATCH}/xhr-profile-${slug}`, {
  headless: false,
  locale: 'pt-BR',
  timezoneId: 'America/Sao_Paulo',
  viewport: null,
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
})

const hits: Array<{ url: string; method: string; status: number; bytes: number; arrays: ReturnType<typeof productArrays>; body?: string }> = []

ctx.on('response', async (res: any) => {
  try {
    const rurl = res.url()
    const ct = res.headers()['content-type'] ?? ''
    if (!ct.includes('json')) return
    if (/analytics|metrics|telemetry|beacon|log|gtm|tag|pixel/i.test(rurl)) return
    const text = await res.text()
    if (text.length < 200) return
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { return }
    const arrays = productArrays(parsed)
    if (arrays.length === 0) return
    hits.push({ url: rurl, method: res.request().method(), status: res.status(), bytes: text.length, arrays, body: text.slice(0, 400_000) })
  } catch { /* response body may be gone */ }
})

const page = ctx.pages()[0] ?? (await ctx.newPage())
await ctx.route('**/*', async (r: any) => {
  const t = r.request().resourceType()
  if (t === 'image' || t === 'media' || t === 'font') return r.abort()
  return r.continue()
})

try {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await page.waitForTimeout(6000)
  if (scroll) for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 1600); await page.waitForTimeout(1200) }
  await page.waitForTimeout(2000)
} catch (e) {
  console.log('nav:', (e as Error).message.slice(0, 120))
}

const html = await page.content()
await writeFile(`${SCRATCH}/${slug}.rendered.html`, html, 'utf8')
console.log(`=== ${slug}: rendered ${html.length} bytes, title="${(await page.title()).slice(0, 70)}"`)
console.log(`--- ${hits.length} JSON responses containing product arrays ---`)
for (const [i, h] of hits.entries()) {
  console.log(`\n[${i}] ${h.method} ${h.status} ${Math.round(h.bytes / 1024)}kb`)
  console.log(`    ${h.url.slice(0, 200)}`)
  for (const a of h.arrays.slice(0, 3)) {
    console.log(`    path="${a.path}" count=${a.count} first="${a.first}"`)
    console.log(`      keys: ${a.keys.join(',')}`)
  }
  if (h.body) await writeFile(`${SCRATCH}/${slug}.xhr${i}.json`, h.body, 'utf8')
}

await ctx.close()
