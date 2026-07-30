const mod: any = await import('patchright')
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const ctx = await mod.chromium.launchPersistentContext(`${S}/probe-profile`, {
  headless: false, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: null,
  executablePath: process.env.CHROME_PATH,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--mute-audio'],
})
const page = ctx.pages()[0] ?? (await ctx.newPage())
const url = process.argv[2]!
for (let i = 1; i <= 3; i++) {
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e: any) => { console.log('nav err', e.message); return null })
  await page.waitForTimeout(6000)
  const html = await page.content()
  console.log(`attempt ${i}: status=${res?.status()} bytes=${html.length} title="${(await page.title()).slice(0,60)}"`)
  if (html.length > 50000) { console.log('cookies:', (await ctx.cookies()).map((c: any) => c.name).slice(0, 12).join(',')); break }
}
await ctx.close()
