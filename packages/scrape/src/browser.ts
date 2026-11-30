import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { RawCapture, StoreId } from '@hub/schema'
import type { ApiRequest, StoreAdapter } from '@hub/stores'
import { CookieJar } from './cookies.js'

/**
 * The escalation path: a real Chrome with a persistent per-store profile.
 *
 * Chrome is started as a plain subprocess and then attached to over CDP, rather than
 * launched through the driver. This is not a stylistic choice — it is the difference
 * between reaching a store and not:
 *
 *   store        driver-launched      spawned + CDP attach
 *   magalu       Akamai denial        3.5 MB, 168 prices
 *   netshoes     Access Denied        1.3 MB,  30 prices
 *   casasbahia   empty result set     615 KB,  91 prices
 *   centauro     403                  1.0 MB, 155 prices
 *
 * Same machine, same residential IP, same Chrome binary, same cold profile — measured
 * back to back. `launchPersistentContext` adds a set of flags (`--enable-automation`,
 * `--remote-debugging-pipe`, blink automation toggles) that Akamai reads directly, and
 * no amount of adapter cleverness gets past them. Started the way a desktop launcher
 * starts it, the same browser is served normally.
 *
 * So: no automation flags, no `--no-sandbox`, no `--disable-gpu` — every one of those
 * is a fingerprint, and the WAFs check. Images are disabled through Chrome's own
 * setting instead of route interception, which keeps the CPU saving (the single largest
 * lever on a 2-core box) without enabling the CDP Fetch domain to get it.
 *
 * Only one browser is open at a time and it is kept warm for a short window, so a
 * multi-store search visits each store's profile once instead of booting Chrome per
 * store.
 *
 * patchright is a stealth-patched Playwright; it is loaded lazily so that packages
 * importing types from here do not pay for the driver.
 */

/**
 * Cookies that carry a WAF's verdict about this browser: Cloudflare, Akamai, DataDome,
 * PerimeterX, Imperva, Kasada. None of them is a login — clearing them costs a challenge
 * round trip, keeping a poisoned one costs the store entirely.
 */
const CHALLENGE_COOKIES = [
  /^cf_clearance$/i,
  /^__cf_bm$/i,
  /^_cfuvid$/i,
  /^_abck$/i,
  /^bm_(sz|sv|s|mi)$/i,
  /^ak_bmsc$/i,
  /^datadome$/i,
  /^_px(3|hd|vid|_)?/i,
  /^incap_ses/i,
  /^visid_incap/i,
  /^nlbi_/i,
  /^reese84$/i,
  /^KP_UIDz/i,
]

export function isChallengeCookie(name: string): boolean {
  return CHALLENGE_COOKIES.some((re) => re.test(name))
}

/**
 * What a desktop launcher passes, plus a debugging port and the memory cap this box
 * needs. Nothing here announces automation.
 *
 * `--blink-settings=imagesEnabled=false` replaces the old route-level image blocking:
 * same CPU saving, no CDP Fetch domain, and it survives attaching over CDP where a
 * per-context route handler would have to be re-registered.
 */
const CHROME_ARGS = [
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=Translate,MediaRouter',
  '--blink-settings=imagesEnabled=false',
  '--js-flags=--max-old-space-size=384',
  '--window-size=1366,900',
  '--mute-audio',
  '--lang=pt-BR',
]

export interface BrowserOptions {
  profilesDir: string
  headless?: boolean
  keepAliveMs?: number
  navTimeoutMs?: number
  /**
   * Path to a real Google Chrome binary. Strongly preferred over the bundled
   * Chromium-for-Testing build: verified against Magazine Luiza, the bundled build is
   * rejected outright (403) where real Chrome is served a 200.
   */
  chromePath?: string
  now?: () => Date
}

interface OpenContext {
  storeId: StoreId
  // Typed as unknown-ish on purpose: the driver types are only available at runtime.
  context: any
  browser: any
  child: ChildProcess
  closeTimer: NodeJS.Timeout | null
}

/**
 * Start Chrome as a plain subprocess on a free debugging port.
 *
 * Headless is passed as `--headless=new` rather than through the driver, and stays the
 * exception: a headless Chrome is detectable however it is started, which is why the
 * worker runs headed under Xvfb in the container.
 */
async function spawnChrome(opts: {
  chromePath?: string
  userDataDir: string
  headless: boolean
  extraArgs?: string[]
}): Promise<{ child: ChildProcess; port: number }> {
  const port = await freePort()
  const extra = opts.extraArgs ?? []
  // Later flags win in Chrome, but a duplicate --window-size is still noise; drop the
  // default when a caller overrides it.
  const overridden = new Set(extra.map((a) => a.split('=')[0]))
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${opts.userDataDir}`,
    ...CHROME_ARGS.filter((a) => !overridden.has(a.split('=')[0] ?? a)),
    ...extra,
    ...(opts.headless ? ['--headless=new'] : []),
    'about:blank',
  ]

  const child = spawn(opts.chromePath ?? 'google-chrome', args, {
    stdio: 'ignore',
    // pt-BR clock without a driver-injected timezone override, which is itself a tell.
    env: { ...process.env, TZ: 'America/Sao_Paulo', LANG: 'pt_BR.UTF-8' },
  })
  child.unref?.()
  return { child, port }
}

/** Ask the OS for a port instead of guessing, so two stores never collide. */
async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => (port === 0 ? reject(new Error('no free port')) : resolve(port)))
    })
  })
}

/**
 * Wait for Chrome to exit, then kill it if it will not.
 *
 * A profile directory is single-writer. Leaving one Chrome behind does not cost a
 * process, it costs the store: every later launch against that profile aborts with
 * "The profile appears to be in use by another Google Chrome process".
 */
async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return

  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off('exit', done)
      child.kill('SIGKILL')
      resolve()
    }, timeoutMs)
    timer.unref?.()
    child.once('exit', done)
  })
}

/** Chrome opens the port a beat after the process starts; poll rather than sleep-and-hope. */
async function connectWithRetry(chromium: any, port: number, attempts = 60): Promise<any> {
  let last: unknown = null
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    } catch (err) {
      last = err
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  throw new Error(
    `chrome never opened its debugging port on ${port}: ${last instanceof Error ? last.message : String(last)}`,
  )
}

export class BrowserPool {
  private driver: any = null
  private open: OpenContext | null = null
  private readonly keepAliveMs: number
  private readonly navTimeoutMs: number
  private readonly now: () => Date
  /** Cookies are mirrored here so the HTTP transport never has to boot a browser. */
  readonly jar: CookieJar

  constructor(private readonly opts: BrowserOptions) {
    this.keepAliveMs = opts.keepAliveMs ?? 90_000
    this.navTimeoutMs = opts.navTimeoutMs ?? 45_000
    this.now = opts.now ?? (() => new Date())
    this.jar = new CookieJar(opts.profilesDir)
  }

  /** Mirror the live context's cookies to disk for the HTTP transport. */
  private async exportCookies(storeId: StoreId): Promise<void> {
    const ctx = this.open?.storeId === storeId ? this.open.context : null
    if (ctx === null) return
    try {
      const cookies = await ctx.cookies()
      await this.jar.save(storeId, cookies)
    } catch {
      /* non-fatal: the HTTP path simply goes without cookies */
    }
  }

  private async loadDriver(): Promise<any> {
    if (this.driver !== null) return this.driver
    const mod: any = await import('patchright')
    this.driver = mod.chromium ?? mod.default?.chromium
    if (!this.driver) throw new Error('patchright chromium driver unavailable')
    return this.driver
  }

  /**
   * Open a store's profile in a spawned Chrome and attach to it.
   *
   * The single place a browser is started. Every caller — search, quarantine, the
   * hand-driven login window — goes through here, so no path can quietly reintroduce
   * the driver launcher and its automation flags.
   */
  private async openProfile(
    storeId: StoreId,
    opts: { headless: boolean; extraArgs?: string[] },
  ): Promise<{ context: any; browser: any; child: ChildProcess }> {
    const chromium = await this.loadDriver()
    const userDataDir = join(this.opts.profilesDir, storeId)
    await mkdir(userDataDir, { recursive: true })

    const { child, port } = await spawnChrome({
      chromePath: this.opts.chromePath,
      userDataDir,
      headless: opts.headless,
      extraArgs: opts.extraArgs,
    })

    let browser: any
    try {
      browser = await connectWithRetry(chromium, port)
    } catch (err) {
      child.kill('SIGKILL')
      throw err
    }

    // An attached browser already owns its default context; there is nothing to create.
    const context = browser.contexts()[0]
    if (context === undefined) {
      await browser.close().catch(() => undefined)
      await waitForExit(child, 5_000)
      throw new Error(`chrome for ${storeId} exposed no browser context`)
    }

    return { context, browser, child }
  }

  /** Ensure the persistent context for this store is the live one. */
  private async contextFor(storeId: StoreId): Promise<any> {
    if (this.open?.storeId === storeId) {
      if (this.open.closeTimer) {
        clearTimeout(this.open.closeTimer)
        this.open.closeTimer = null
      }
      return this.open.context
    }

    await this.closeOpen()

    const { context, browser, child } = await this.openProfile(storeId, {
      headless: this.opts.headless ?? true,
    })
    context.setDefaultNavigationTimeout(this.navTimeoutMs)

    this.open = { storeId, context, browser, child, closeTimer: null }
    return context
  }

  /** Let the context linger briefly in case another job for the same store follows. */
  private scheduleClose(): void {
    if (this.open === null) return
    if (this.open.closeTimer) clearTimeout(this.open.closeTimer)
    const target = this.open
    target.closeTimer = setTimeout(() => {
      if (this.open === target) void this.closeOpen()
    }, this.keepAliveMs)
    // Do not hold the process open purely for the keep-alive window.
    target.closeTimer.unref?.()
  }

  private async closeOpen(): Promise<void> {
    const current = this.open
    this.open = null
    if (current === null) return
    if (current.closeTimer) clearTimeout(current.closeTimer)

    // Disconnecting the CDP client does not stop the browser we spawned. Ask Chrome to
    // exit so it flushes the profile, then make sure it actually did: a leaked Chrome
    // holds a lock on the store's profile and every later fetch for that store fails
    // with "profile appears to be in use".
    try {
      await current.browser.close()
    } catch {
      /* already gone */
    }
    await waitForExit(current.child, 5_000)
  }

  async close(): Promise<void> {
    await this.closeOpen()
  }

  /**
   * Drop the bot-management cookies a store planted, so the next attempt starts clean.
   *
   * A persistent profile is what makes this stack look like a returning human, and it is
   * also how a block becomes permanent: Cloudflare flags the profile once and every later
   * visit replays the flag. Measured on this box — same launch config, same machine, same
   * residential IP — the app's Centauro profile returned 403 with 26 stored cookies while
   * an empty profile returned 200. Hand-driven Chrome always worked because it was never
   * the flagged profile.
   *
   * Only WAF cookies go. Wiping the profile would unblock the store and log the user out
   * of it, and a seeded marketplace session costs a headful login to replace.
   */
  async quarantine(storeId: StoreId): Promise<number> {
    let cleared = 0
    try {
      // Goes through the normal path: one way to open a profile, and the profile lock
      // is respected rather than raced.
      const context = await this.contextFor(storeId)
      const before = (await context.cookies()) as Array<{ name: string }>
      const keep = before.filter((c) => !isChallengeCookie(c.name))
      cleared = before.length - keep.length
      if (cleared > 0) {
        await context.clearCookies()
        if (keep.length > 0) await context.addCookies(keep as never)
      }
      await this.jar.save(storeId, (await context.cookies()) as never)
    } catch {
      /* non-fatal: a profile we cannot open is one the next fetch will recreate */
    } finally {
      // Do not leave the cleaned profile warm — the point is that the next fetch is a
      // fresh approach to the store.
      await this.closeOpen()
    }

    return cleared
  }

  /** Load a search page and capture its rendered markup. */
  async capturePage(
    store: StoreAdapter,
    url: string,
    opts: { humanize?: boolean; query?: string } = {},
  ): Promise<RawCapture> {
    const context = await this.contextFor(store.id)
    const page = context.pages()[0] ?? (await context.newPage())
    let status: number | null = null

    try {
      const response = await page.goto(url, { waitUntil: 'domcontentloaded' })
      status = response?.status() ?? null

      if (store.ready) {
        await page
          .waitForSelector(store.ready, { timeout: this.navTimeoutMs })
          .catch(() => undefined)
      }
      if (opts.humanize !== false) await humanize(page)
      if (store.scroll) await scrollPage(page)

      const html = await page.content()
      await this.exportCookies(store.id)
      return {
        storeId: store.id,
        query: opts.query ?? '',
        url,
        finalUrl: page.url(),
        status,
        transport: 'browser',
        html,
        json: null,
        capturedAt: this.now().toISOString(),
      }
    } catch (err) {
      return {
        storeId: store.id,
        query: opts.query ?? '',
        url,
        finalUrl: url,
        status: status ?? 599,
        transport: 'browser',
        html: null,
        json: null,
        capturedAt: this.now().toISOString(),
      }
    } finally {
      this.scheduleClose()
    }
  }

  /**
   * Call the store's own search API from inside the page context, so its cookies,
   * origin and WAF checks all pass. This is the path that makes VTEX and similar
   * endpoints reachable at all — they reject the same request made from outside.
   */
  async captureApi(
    store: StoreAdapter,
    request: ApiRequest,
    pageUrl: string,
    query = '',
  ): Promise<RawCapture> {
    const context = await this.contextFor(store.id)
    const page = context.pages()[0] ?? (await context.newPage())

    try {
      if (!page.url().startsWith(new URL(pageUrl).origin)) {
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined)
      }

      const result = await page.evaluate(
        async (req: { url: string; method: string; headers: Record<string, string>; body?: string }) => {
          const res = await fetch(req.url, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            credentials: 'include',
          })
          const text = await res.text()
          return { status: res.status, text, finalUrl: res.url }
        },
        {
          url: request.url,
          method: request.method ?? 'GET',
          headers: { accept: 'application/json, text/plain, */*', ...(request.headers ?? {}) },
          body: request.body,
        },
      )

      let json: unknown = null
      let html: string | null = null
      try {
        json = JSON.parse(result.text)
      } catch {
        html = result.text
      }

      await this.exportCookies(store.id)
      return {
        storeId: store.id,
        query,
        url: request.url,
        finalUrl: result.finalUrl || request.url,
        status: result.status,
        transport: 'browser',
        html,
        json,
        capturedAt: this.now().toISOString(),
      }
    } catch {
      return {
        storeId: store.id,
        query,
        url: request.url,
        finalUrl: request.url,
        status: 599,
        transport: 'browser',
        html: null,
        json: null,
        capturedAt: this.now().toISOString(),
      }
    } finally {
      this.scheduleClose()
    }
  }

  /**
   * Cookies for the HTTP transport to borrow, read from the on-disk jar.
   *
   * Deliberately does NOT touch the live browser: doing so would boot a Chrome
   * context just to read cookies, which is exactly the cost the HTTP transport
   * exists to avoid.
   */
  async cookieHeaderFor(storeId: StoreId): Promise<string> {
    return this.jar.headerFor(storeId)
  }

  /** Verify a store's logged-in marker on its own home page. */
  async checkSession(store: StoreAdapter): Promise<boolean | null> {
    if (!store.loggedInMarker) return null
    const context = await this.contextFor(store.id)
    const page = context.pages()[0] ?? (await context.newPage())
    try {
      await page.goto(store.homeUrl, { waitUntil: 'domcontentloaded' })
      const found = await page
        .waitForSelector(store.loggedInMarker, { timeout: 8_000 })
        .then(() => true)
        .catch(() => false)
      await this.exportCookies(store.id)
      return found
    } catch {
      return null
    } finally {
      this.scheduleClose()
    }
  }

  /**
   * Open a window for the user to drive by hand — log in, or clear a CAPTCHA — and verify
   * the outcome once they say they are finished.
   *
   * Any other context is closed first: Chrome refuses to open a profile directory twice,
   * and a half-open headless context holding the same profile is the one way this reliably
   * fails.
   *
   * The window is always headful and never route-blocks: a CAPTCHA is usually an image or
   * a font, and blocking those is what makes a challenge impossible to solve by hand.
   */
  async openInteractive(
    store: StoreAdapter,
    opts: {
      mode: 'login' | 'unblock'
      /** Where to land. Defaults to the login page or the store's home. */
      url?: string
      /** Called once the window is up, so the caller can tell the user it is ready. */
      onReady?: () => void | Promise<void>
      /** Polled until it returns true, meaning the user pressed "done". */
      shouldFinish: () => boolean | Promise<boolean>
      timeoutMs?: number
      pollMs?: number
    },
  ): Promise<{ ok: boolean; detail: string }> {
    const timeoutMs = opts.timeoutMs ?? 15 * 60 * 1000
    const pollMs = opts.pollMs ?? 1_000

    await this.closeOpen()

    // Images on: the user has to see the page to solve whatever is on it.
    const { context, browser, child } = await this.openProfile(store.id, {
      headless: false,
      extraArgs: [
        '--window-size=1280,900',
        '--window-position=80,60',
        '--blink-settings=imagesEnabled=true',
      ],
    })

    try {
      const page = context.pages()[0] ?? (await context.newPage())
      const landing =
        opts.url ?? (opts.mode === 'login' ? (store.loginUrl ?? store.homeUrl) : store.homeUrl)
      await page.goto(landing, { waitUntil: 'domcontentloaded' }).catch(() => undefined)
      await opts.onReady?.()

      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await opts.shouldFinish()) {
          const verdict = await this.verifyInteractive(context, page, store, opts.mode)
          await this.jar
            .save(store.id, await context.cookies().catch(() => []))
            .catch(() => undefined)
          return verdict
        }
        await new Promise((r) => setTimeout(r, pollMs))
      }

      // Save whatever session exists even on timeout: the user may have logged in and
      // simply walked away without confirming.
      await this.jar.save(store.id, await context.cookies().catch(() => [])).catch(() => undefined)
      return {
        ok: false,
        detail: `tempo esgotado depois de ${Math.round(timeoutMs / 60000)} minutos`,
      }
    } finally {
      await browser.close().catch(() => undefined)
      await waitForExit(child, 5_000)
    }
  }

  /**
   * Did the hand-driven session actually achieve anything?
   *
   * For a login, the store's own logged-in marker is the evidence. For an unblock, the
   * test is whether a normal search page now loads without a challenge — the honest check,
   * since a CAPTCHA cleared in one tab does not always clear for the next request.
   */
  private async verifyInteractive(
    context: any,
    page: any,
    store: StoreAdapter,
    mode: 'login' | 'unblock',
  ): Promise<{ ok: boolean; detail: string }> {
    const { detectChallenge } = await import('@hub/stores')

    if (mode === 'login') {
      if (!store.loggedInMarker) {
        return {
          ok: true,
          detail: 'sessão salva (esta loja não declara marcador de login)',
        }
      }
      await page.goto(store.homeUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined)
      const found = await page
        .waitForSelector(store.loggedInMarker, { timeout: 10_000 })
        .then(() => true)
        .catch(() => false)
      return found
        ? { ok: true, detail: `login confirmado (${store.loggedInMarker} encontrado)` }
        : {
            ok: false,
            detail:
              `não deu para confirmar o login: ${store.loggedInMarker} não apareceu em ` +
              `${store.homeUrl}. A sessão foi salva mesmo assim — se você tem certeza de que ` +
              `logou, o marcador mudou e precisa ser atualizado no adaptador.`,
          }
    }

    const probeUrl = store.search({ query: 'tenis', page: 1 })
    const response = await page
      .goto(probeUrl, { waitUntil: 'domcontentloaded' })
      .catch(() => null)
    const html = await page.content().catch(() => '')
    const check = detectChallenge({
      storeId: store.id,
      query: 'tenis',
      url: probeUrl,
      finalUrl: page.url(),
      status: response?.status() ?? null,
      transport: 'browser',
      html,
      json: null,
      capturedAt: new Date().toISOString(),
    })

    return check.blocked
      ? { ok: false, detail: `ainda bloqueada: ${check.reason} (${check.detail ?? ''})` }
      : { ok: true, detail: 'a página de busca voltou a carregar normalmente' }
  }

  /** Headful login seeding. Returns once the caller signals completion. */
  async openForLogin(
    store: StoreAdapter,
    waitForEnter: () => Promise<void>,
  ): Promise<boolean | null> {
    await this.closeOpen()

    const { context, browser, child } = await this.openProfile(store.id, {
      headless: false,
      extraArgs: ['--blink-settings=imagesEnabled=true'],
    })
    try {
      const page = context.pages()[0] ?? (await context.newPage())
      await page.goto(store.loginUrl ?? store.homeUrl, { waitUntil: 'domcontentloaded' })
      await waitForEnter()
      if (!store.loggedInMarker) return null
      await page.goto(store.homeUrl, { waitUntil: 'domcontentloaded' })
      return await page
        .waitForSelector(store.loggedInMarker, { timeout: 10_000 })
        .then(() => true)
        .catch(() => false)
    } finally {
      await browser.close().catch(() => undefined)
      await waitForExit(child, 5_000)
    }
  }
}

/** Mouse movement and a variable scroll, so behaviour is not perfectly robotic. */
async function humanize(page: any): Promise<void> {
  try {
    await page.mouse.move(60 + Math.random() * 800, 60 + Math.random() * 400, { steps: 8 })
    await page.mouse.wheel(0, 400 + Math.random() * 1200)
  } catch {
    /* non-fatal */
  }
  await new Promise((r) => setTimeout(r, 600 + Math.random() * 1200))
}

/** Infinite-scroll stores render nothing useful until scrolled. */
async function scrollPage(page: any, rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    try {
      await page.mouse.wheel(0, 1200 + Math.random() * 1200)
    } catch {
      return
    }
    await new Promise((r) => setTimeout(r, 700 + Math.random() * 900))
  }
}
