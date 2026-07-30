import type { RawCapture, StoreId } from '@hub/schema'
import type { ApiRequest } from '@hub/stores'

/**
 * The cheap path: a plain request with believable headers and whatever cookies the
 * store's browser profile has. No Chrome boot, no render — roughly 200-600 ms per
 * page instead of several seconds.
 *
 * Many of these stores answer JSON here. The ones that do not answer with a 403 or a
 * bot wall, and the caller escalates to the browser transport. That escalation is the
 * design: pay for a browser only where a browser is actually required.
 */

const CHROME_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

export interface HttpFetchOptions {
  storeId: StoreId
  /** Search term this fetch answers; kept on the capture for the relevance gate. */
  query?: string
  url: string
  cookieHeader?: string
  request?: ApiRequest
  timeoutMs?: number
  /** Referer to present, usually the store's own search page. */
  referer?: string
  now?: () => Date
}

export async function httpFetch(opts: HttpFetchOptions): Promise<RawCapture> {
  const { storeId, cookieHeader, request, timeoutMs = 20_000 } = opts
  const url = request?.url ?? opts.url
  const now = opts.now ?? (() => new Date())

  const wantsJson = request !== undefined
  const headers: Record<string, string> = {
    'user-agent': CHROME_UA,
    accept: wantsJson
      ? 'application/json, text/plain, */*'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
    'accept-encoding': 'gzip, deflate, br',
    'sec-ch-ua': '"Chromium";v="140", "Not=A?Brand";v="24", "Google Chrome";v="140"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Linux"',
    'sec-fetch-dest': wantsJson ? 'empty' : 'document',
    'sec-fetch-mode': wantsJson ? 'cors' : 'navigate',
    'sec-fetch-site': wantsJson ? 'same-origin' : 'none',
    'upgrade-insecure-requests': '1',
    ...(opts.referer ? { referer: opts.referer } : {}),
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
    ...(request?.headers ?? {}),
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const res = await fetch(url, {
      method: request?.method ?? 'GET',
      headers,
      body: request?.body,
      redirect: 'follow',
      signal: controller.signal,
    })

    const contentType = res.headers.get('content-type') ?? ''
    const text = await res.text()

    let json: unknown = null
    let html: string | null = null
    if (contentType.includes('json') || (wantsJson && looksLikeJson(text))) {
      try {
        json = JSON.parse(text)
      } catch {
        html = text
      }
    } else {
      html = text
    }

    return {
      storeId,
      query: opts.query ?? '',
      url,
      finalUrl: res.url || url,
      status: res.status,
      transport: 'http',
      html,
      json,
      capturedAt: now().toISOString(),
    }
  } catch (err) {
    const aborted = (err as Error).name === 'AbortError'
    return {
      storeId,
      query: opts.query ?? '',
      url,
      finalUrl: url,
      // No HTTP status: signal a transport failure the verdict layer can classify.
      status: aborted ? 408 : 599,
      transport: 'http',
      html: null,
      json: null,
      capturedAt: now().toISOString(),
    }
  } finally {
    clearTimeout(timer)
  }
}

function looksLikeJson(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith('{') || t.startsWith('[')
}
