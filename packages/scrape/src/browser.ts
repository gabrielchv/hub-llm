import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { RawCapture, StoreId } from '@hub/schema'
import type { ApiRequest, StoreAdapter } from '@hub/stores'
import { CookieJar } from './cookies.js'

/**
 * The escalation path: a real Chromium with a persistent per-store profile.
 *
 * Only one context is open at a time and the context is kept warm for a short window,
 * so a multi-store search visits each store's profile once instead of booting a
 * browser per store. Images, media and fonts are aborted at the route level — the
 * single largest CPU and memory lever on a 2-core box.
 *
 * patchright is a stealth-patched Playwright; it is loaded lazily so that packages
 * importing types from here do not pay for the driver.
 */

const BLOCKED_RESOURCES = new Set(['image', 'media', 'font'])

const CHROME_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-features=site-per-process,IsolateOrigins',
  '--js-flags=--max-old-space-size=384',
  '--window-size=1366,900',
  '--mute-audio',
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
  closeTimer: NodeJS.Timeout | null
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

    const chromium = await this.loadDriver()
    const userDataDir = join(this.opts.profilesDir, storeId)
    await mkdir(userDataDir, { recursive: true })

    const headless = this.opts.headless ?? true
    const context = await chromium.launchPersistentContext(userDataDir, {
      headless,
      // A headed browser reporting a fixed viewport that disagrees with its real window
      // is itself a signal. Observed: OLX behind Cloudflare 403s with a forced viewport
      // and passes with `null`, which uses the actual window size.
      viewport: headless ? { width: 1366, height: 900 } : null,
      locale: 'pt-BR',
      timezoneId: 'America/Sao_Paulo',
      args: CHROME_ARGS,
      ...(this.opts.chromePath ? { executablePath: this.opts.chromePath } : {}),
    })
    context.setDefaultNavigationTimeout(this.navTimeoutMs)
    await context.route('**/*', async (route: any) => {
      try {
        if (BLOCKED_RESOURCES.has(route.request().resourceType())) await route.abort()
        else await route.continue()
      } catch {
        try {
          await route.continue()
        } catch {
          /* route already handled */
        }
      }
    })

    this.open = { storeId, context, closeTimer: null }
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
    try {
      await current.context.close()
    } catch {
      /* already gone */
    }
  }

  async close(): Promise<void> {
    await this.closeOpen()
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

    const chromium = await this.loadDriver()
    await this.closeOpen()

    const userDataDir = join(this.opts.profilesDir, store.id)
    await mkdir(userDataDir, { recursive: true })

    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: null,
      locale: 'pt-BR',
      timezoneId: 'America/Sao_Paulo',
      args: [
        ...CHROME_ARGS.filter((a) => !a.startsWith('--window-size')),
        '--window-size=1280,900',
        '--window-position=80,60',
      ],
      ...(this.opts.chromePath ? { executablePath: this.opts.chromePath } : {}),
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
      await context.close().catch(() => undefined)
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
    const chromium = await this.loadDriver()
    await this.closeOpen()
    const userDataDir = join(this.opts.profilesDir, store.id)
    await mkdir(userDataDir, { recursive: true })

    const context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      viewport: null,
      locale: 'pt-BR',
      timezoneId: 'America/Sao_Paulo',
      args: CHROME_ARGS.filter((a) => !a.startsWith('--window-size')),
      ...(this.opts.chromePath ? { executablePath: this.opts.chromePath } : {}),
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
      await context.close().catch(() => undefined)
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
