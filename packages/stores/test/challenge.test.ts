import { describe, expect, it } from 'vitest'
import type { RawCapture } from '@hub/schema'
import { detectChallenge, detectSession } from '@hub/stores'

function capture(overrides: Partial<RawCapture> = {}): RawCapture {
  return {
    storeId: 'amazon',
    query: 'x',
    url: 'https://example.com.br/s?k=x',
    finalUrl: 'https://example.com.br/s?k=x',
    status: 200,
    transport: 'http',
    html: null,
    json: null,
    capturedAt: '2026-07-30T00:00:00.000Z',
    ...overrides,
  }
}

/** A page big enough that the size gate treats it as a real document. */
function bigPage(body: string): string {
  return `<html><body>${body}${'<div class="product">x</div>'.repeat(3000)}</body></html>`
}

describe('detectChallenge', () => {
  it('flags hard HTTP blocks', () => {
    expect(detectChallenge(capture({ status: 403 })).reason).toBe('blocked')
    expect(detectChallenge(capture({ status: 429 })).reason).toBe('blocked')
    expect(detectChallenge(capture({ status: 401 })).reason).toBe('session_expired')
    expect(detectChallenge(capture({ status: 503 })).reason).toBe('http_error')
  })

  it('flags an empty body as a transport failure, not an empty market', () => {
    const check = detectChallenge(capture({ html: '', json: null }))
    expect(check.blocked).toBe(true)
    expect(check.reason).toBe('http_error')
  })

  it('detects the Akamai bm-verify interstitial observed live on Amazon', () => {
    const html =
      `<!DOCTYPE html><html><head><meta http-equiv="refresh" ` +
      `content="5; URL='/s?k=vans&bm-verify=AAQAAAAN_abc'" /><title> </title></head>` +
      `<body><iframe src="https://m.media-amazon.com/images/S/sash/x.gif"></iframe></body></html>`
    const check = detectChallenge(capture({ html }))
    expect(check.blocked).toBe(true)
    expect(check.reason).toBe('challenge')
  })

  it('detects a tiny meta-refresh interstitial even without a known vendor marker', () => {
    const html = `<html><head><meta http-equiv="refresh" content="3; URL='/retry'"></head><body></body></html>`
    expect(detectChallenge(capture({ html })).reason).toBe('challenge')
  })

  it('detects the Magazine Luiza block page', () => {
    const html = `<html><head><title>Magazine Luiza | Não é possível acessar a página</title></head><body></body></html>`
    expect(detectChallenge(capture({ html })).reason).toBe('challenge')
  })

  it('does not flag a large real page that merely mentions captcha', () => {
    // Regression: a 1 MB Centauro results page carrying a reCAPTCHA login script was
    // classified as blocked by an earlier, over-broad marker list.
    const html = bigPage('<script src="https://www.google.com/recaptcha/api.js"></script>')
    const check = detectChallenge(capture({ html }))
    expect(check.blocked).toBe(false)
    expect(check.reason).toBeNull()
  })

  it('does not flag a large page containing the words access denied in content', () => {
    const html = bigPage('<p>Curso: como evitar Access Denied no seu servidor</p>')
    expect(detectChallenge(capture({ html })).blocked).toBe(false)
  })

  it('passes a JSON-only capture through', () => {
    expect(detectChallenge(capture({ html: null, json: { products: [] } })).blocked).toBe(false)
  })
})

describe('detectSession', () => {
  it('returns null without a marker or html', () => {
    expect(detectSession(null, '.my-account')).toBeNull()
    expect(detectSession('<html></html>', undefined)).toBeNull()
  })

  it('detects the marker token in markup', () => {
    expect(detectSession('<a class="nav-my-account">Minha conta</a>', '.nav-my-account')).toBe(true)
    expect(detectSession('<a class="nav-login">Entrar</a>', '.nav-my-account')).toBe(false)
  })

  it('handles attribute-selector markers', () => {
    expect(detectSession('<div data-testid="user-menu"></div>', '[data-testid="user-menu"]')).toBe(
      true,
    )
  })
})

describe('detectChallenge — landing URL', () => {
  it('detects the Mercado Livre captcha wall, which looks like a normal page', () => {
    // Observed live: HTTP 200, 75 KB of styled markup, title "Seguridad — Mercado Libre",
    // no English or Portuguese block phrase anywhere. Only the URL gives it away.
    const check = detectChallenge(
      capture({
        storeId: 'mercadolivre',
        status: 200,
        finalUrl: 'https://www.mercadolivre.com.br/captcha/wall?go_url=https%3A%2F%2Flista…&tid=8d',
        html: bigPage('<h1>Seguridad</h1>'),
      }),
    )
    expect(check.blocked).toBe(true)
    expect(check.reason).toBe('challenge')
  })

  it('detects an account-verification redirect as a session problem', () => {
    const check = detectChallenge(
      capture({
        finalUrl: 'https://www.mercadolivre.com.br/gz/account-verification?go=x',
        html: bigPage(''),
      }),
    )
    expect(check.reason).toBe('session_expired')
  })

  it('keeps query strings out of the reported detail', () => {
    const check = detectChallenge(
      capture({ finalUrl: 'https://x.com.br/captcha/wall?tid=secret', html: bigPage('') }),
    )
    expect(check.detail).not.toContain('secret')
  })

  it('does not flag a normal search URL', () => {
    const check = detectChallenge(
      capture({ finalUrl: 'https://lista.mercadolivre.com.br/tenis-vans', html: bigPage('') }),
    )
    expect(check.blocked).toBe(false)
  })
})
