import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { StoreId } from '@hub/schema'

/**
 * Cookie jar mirrored to disk, so the HTTP transport can borrow a store's session
 * without launching Chrome.
 *
 * Without this the cheap path is not cheap: reading cookies from the live browser
 * costs a full context boot, which is the very expense the HTTP transport exists to
 * avoid. The browser profile stays authoritative; this is a one-way export refreshed
 * after every browser capture.
 */

export interface StoredCookie {
  name: string
  value: string
  domain?: string
  path?: string
  expires?: number
}

export class CookieJar {
  private cache = new Map<StoreId, { cookies: StoredCookie[]; loadedAt: number }>()

  constructor(private readonly profilesDir: string) {}

  private fileFor(storeId: StoreId): string {
    return join(this.profilesDir, storeId, 'cookies.json')
  }

  async save(storeId: StoreId, cookies: StoredCookie[]): Promise<void> {
    const file = this.fileFor(storeId)
    await mkdir(dirname(file), { recursive: true })
    const slim = cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
    }))
    await writeFile(file, JSON.stringify(slim), 'utf8')
    this.cache.set(storeId, { cookies: slim, loadedAt: Date.now() })
  }

  async load(storeId: StoreId): Promise<StoredCookie[]> {
    const cached = this.cache.get(storeId)
    if (cached && Date.now() - cached.loadedAt < 30_000) return cached.cookies
    try {
      const text = await readFile(this.fileFor(storeId), 'utf8')
      const parsed = JSON.parse(text) as StoredCookie[]
      const cookies = Array.isArray(parsed) ? parsed : []
      this.cache.set(storeId, { cookies, loadedAt: Date.now() })
      return cookies
    } catch {
      return []
    }
  }

  /** Cookie header for a store, dropping anything already expired. */
  async headerFor(storeId: StoreId): Promise<string> {
    const cookies = await this.load(storeId)
    const nowSec = Date.now() / 1000
    return cookies
      .filter((c) => c.expires === undefined || c.expires === -1 || c.expires > nowSec)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ')
  }
}
