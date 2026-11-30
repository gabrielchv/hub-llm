/**
 * Shape of Shopee's own search API, read from inside a real page.
 *
 * The search grid renders "R$" and the digits in separate unclassed spans, which is the
 * markup a selector rule rots on first. The page itself calls
 * /api/v4/search/search_items and gets every field already typed — so the adapter should
 * replay that call rather than parse the grid. Issued from the page context because the
 * endpoint checks the session and headers the document set up.
 *
 * Run: pnpm exec tsx tools/probe-shopee-api.mts
 */
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'

const mod: any = await import('patchright')
const chromium = mod.chromium

const dir = await mkdtemp(join(tmpdir(), 'shopee-api-'))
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
  await page.goto(`https://shopee.com.br/search?keyword=${encodeURIComponent(QUERY)}`, {
    waitUntil: 'domcontentloaded',
    timeout: 60_000,
  })
  await page.waitForTimeout(9_000)

  const apiUrl =
    `https://shopee.com.br/api/v4/search/search_items?by=relevancy&keyword=${encodeURIComponent(QUERY)}` +
    `&limit=60&newest=0&order=desc&page_type=search&scenario=PAGE_GLOBAL_SEARCH&version=2`

  const result: any = await page.evaluate(async (url: string) => {
    const res = await fetch(url, {
      headers: { 'x-api-source': 'pc', 'x-shopee-language': 'pt-BR', accept: 'application/json' },
      credentials: 'include',
    })
    const text = await res.text()
    return { status: res.status, bytes: text.length, text: text.slice(0, 2_000_000) }
  }, apiUrl)

  console.log(`status=${result.status}  bytes=${result.bytes}`)
  await writeFile(join(OUT, 'shopee-api.json'), result.text, 'utf8')

  const body = JSON.parse(result.text)
  const items = body.items ?? []
  console.log(`items: ${items.length}`)
  const first = items[0]?.item_basic ?? items[0]
  if (first !== undefined) {
    console.log('item_basic keys:', Object.keys(first).slice(0, 60).join(', '))
    console.log(
      JSON.stringify(
        {
          itemid: first.itemid,
          shopid: first.shopid,
          name: first.name,
          price: first.price,
          price_before_discount: first.price_before_discount,
          currency: first.currency,
          stock: first.stock,
          image: first.image,
          shop_location: first.shop_location,
          item_rating: first.item_rating?.rating_star,
          historical_sold: first.historical_sold,
          shipping_from: first.shipping_from,
        },
        null,
        1,
      ),
    )
  }
} catch (err) {
  console.log(`FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
} finally {
  await context.close().catch(() => {})
}
