/** Drives the real UI like a user and screenshots the result. */
const mod: any = await import('patchright')
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const ctx = await mod.chromium.launchPersistentContext(`${S}/ui-profile`, {
  headless: false, viewport: null, locale: 'pt-BR',
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--window-size=1500,1000'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
await page.goto('http://127.0.0.1:3100/', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2500)
console.log('title:', await page.title())
console.log('store chips:', await page.locator('.chip').count())
await page.fill('input[type="search"]', 'ssd 1tb nvme')
await page.click('button[type="submit"]')
console.log('search submitted, waiting for results…')
await page.waitForSelector('.group', { timeout: 150000 }).catch(() => console.log('no .group appeared'))
await page.waitForTimeout(3000)
console.log('result groups rendered:', await page.locator('.group').count())
console.log('offers rendered:', await page.locator('.offer').count())
const firstTitle = await page.locator('.group h2').first().textContent().catch(() => null)
const firstTotal = await page.locator('.group .total').first().textContent().catch(() => null)
console.log('cheapest group:', firstTotal?.trim(), '|', firstTitle?.trim().slice(0, 60))
await page.screenshot({ path: `${S}/ui.png`, fullPage: false })
console.log('screenshot written')
await ctx.close()
