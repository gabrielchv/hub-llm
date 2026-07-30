const mod: any = await import('patchright')
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const ctx = await mod.chromium.launchPersistentContext(`${S}/ui-profile`, {
  headless: false, viewport: null, locale: 'pt-BR',
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--window-size=1600,1100'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
await page.setViewportSize?.({ width: 1600, height: 1100 }).catch(() => {})
await page.goto('http://127.0.0.1:3100/', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(2000)
// Search only the two fast HTTP stores so this is quick and deterministic.
await page.evaluate(async () => {
  const res = await fetch('/api/search', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'ssd 1tb nvme', stores: ['kabum', 'amazon'], pages: 1 }),
  })
  const { searchId } = await res.json()
  ;(window as any).__sid = searchId
})
await page.fill('input[type="search"]', 'ssd 1tb nvme')
await page.click('button[type="submit"]')
await page.waitForSelector('.group', { timeout: 180000 })
await page.waitForTimeout(2500)
console.log('groups:', await page.locator('.group').count(), 'offers:', await page.locator('.offer').count())
await page.evaluate(() => window.scrollTo(0, 380))
await page.waitForTimeout(600)
await page.screenshot({ path: `${S}/ui2.png` })
console.log('shot 2 written')
await ctx.close()
