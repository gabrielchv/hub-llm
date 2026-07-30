/** Final visual check: drive the UI as a user and capture the results grid. */
const mod: any = await import('patchright')
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const ctx = await mod.chromium.launchPersistentContext(`${S}/ui-profile`, {
  headless: false, viewport: null, locale: 'pt-BR',
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--window-size=1560,1080', '--window-position=0,0'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
await page.goto('http://127.0.0.1:3100/', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(1800)
await page.fill('input[type="search"]', 'ssd 1tb nvme')
await page.click('button[type="submit"]')
await page.waitForSelector('.group', { timeout: 120000 })
await page.waitForTimeout(2500)
const groups = await page.locator('.group').count()
const offers = await page.locator('.offer').count()
console.log('groups:', groups, 'offers:', offers)
await page.evaluate(() => window.scrollTo(0, 300))
await page.waitForTimeout(500)
await page.screenshot({ path: `${S}/ui-final.png` })
console.log('screenshot written')
await ctx.close()
