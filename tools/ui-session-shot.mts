const mod: any = await import('patchright')
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const ctx = await mod.chromium.launchPersistentContext(`${S}/ui-profile`, {
  headless: false, viewport: null, locale: 'pt-BR',
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--window-size=1500,760', '--window-position=40,40'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
await page.goto('http://127.0.0.1:3100/', { waitUntil: 'domcontentloaded' })
await page.waitForTimeout(3500)
console.log('session banners:', await page.locator('.session').count())
console.log('banner text:', (await page.locator('.session').first().innerText().catch(() => '')).replace(/\n/g, ' | ').slice(0, 160))
console.log('chips with "resolver":', await page.locator('.chip .fix').count())
await page.screenshot({ path: `${S}/ui-session.png` })
await ctx.close()
