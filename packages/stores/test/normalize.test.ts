import { describe, expect, it } from 'vitest'
import type { RawCapture } from '@hub/schema'
import { computeVerdict, normalizeRecords, queryRelevance } from '@hub/stores'
import type { RawRecord } from '@hub/stores'

const capture: RawCapture = {
  storeId: 'kabum',
  query: 'ssd 1tb',
  url: 'https://www.kabum.com.br/busca/ssd-1tb',
  finalUrl: 'https://www.kabum.com.br/busca/ssd-1tb',
  status: 200,
  transport: 'http',
  html: null,
  json: null,
  capturedAt: '2026-07-30T00:00:00.000Z',
}

const required = ['title', 'priceBrl', 'url'] as const

function rec(over: Partial<RawRecord> = {}): RawRecord {
  return {
    title: 'SSD Sandisk SN350 1TB M.2',
    price: 'R$ 949,99',
    url: 'https://www.kabum.com.br/produto/1/ssd-sandisk',
    ...over,
  }
}

describe('normalizeRecords', () => {
  it('applies parseBrl to prices regardless of the reader that produced them', () => {
    const out = normalizeRecords([rec({ price: '1.117,64' })], {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    expect(out.products[0]?.priceBrl).toBe(1117.64)
  })

  it('drops records missing a title, price or url and counts them as null rates', () => {
    const out = normalizeRecords(
      [rec(), rec({ price: null }), rec({ title: null }), rec({ url: null })],
      { capture, strategy: 'selectors', required: [...required] },
    )
    expect(out.products).toHaveLength(1)
    expect(out.nullRates['priceBrl']).toBe(0.25)
    expect(out.nullRates['title']).toBe(0.25)
    expect(out.nullRates['url']).toBe(0.25)
  })

  it('resolves relative urls against the captured page', () => {
    const out = normalizeRecords([rec({ url: '/produto/9/x' })], {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    expect(out.products[0]?.url).toBe('https://www.kabum.com.br/produto/9/x')
  })

  it('treats free shipping as zero, never as unknown', () => {
    const out = normalizeRecords([rec({ freeShipping: true })], {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    expect(out.products[0]?.shippingBrl).toBe(0)
    expect(out.products[0]?.freeShipping).toBe(true)
  })

  it('leaves unknown shipping null rather than assuming free', () => {
    const out = normalizeRecords([rec()], {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    expect(out.products[0]?.shippingBrl).toBeNull()
  })

  it('collapses the same listing seen twice, keeping the cheaper price', () => {
    const out = normalizeRecords(
      [rec({ price: '999,00' }), rec({ price: '949,99' })],
      { capture, strategy: 'selectors', required: [...required] },
    )
    expect(out.products).toHaveLength(1)
    expect(out.products[0]?.priceBrl).toBe(949.99)
  })

  it('rejects an instalment quote instead of recording it as the price', () => {
    const out = normalizeRecords([rec({ price: '10x de R$ 111,76' })], {
      capture,
      strategy: 'selectors',
      required: [...required],
    })
    expect(out.products).toHaveLength(0)
  })
})

describe('queryRelevance', () => {
  const products = (titles: string[]) =>
    normalizeRecords(
      titles.map((t, i) => rec({ title: t, url: `https://x.com.br/p/${i}` })),
      { capture, strategy: 'embeddedJson', required: [...required] },
    ).products

  it('is high when results answer the query', () => {
    expect(
      queryRelevance(products(['SSD 1TB NVMe', 'SSD Kingston 1TB', 'SSD WD 1TB']), 'ssd 1tb'),
    ).toBe(1)
  })

  it('is zero when results are unrelated', () => {
    expect(
      queryRelevance(products(['Console PlayStation 5 Pro', 'Jogo GTA VI', 'Placa de vídeo RX 7600']), 'ssd 1tb'),
    ).toBe(0)
  })

  it('ignores short tokens so noise words do not inflate the score', () => {
    expect(queryRelevance(products(['Cadeira gamer']), 'de a o')).toBe(1)
  })
})

describe('computeVerdict', () => {
  const base = { nullRates: {}, expect: { minResults: 5, required: [...required] } }

  it('calls a thin result set broken, not an empty market', () => {
    const v = computeVerdict({ ...base, resultCount: 2 })
    expect(v.status).toBe('broken')
    expect(v.reason).toBe('layout_changed')
  })

  it('rejects a full but irrelevant result set', () => {
    // Regression: KaBuM!'s ?query= URL redirected to the homepage and produced 15
    // well-formed promo products. Counting alone reported that store healthy.
    const promos = [
      'Console PlayStation 5 Pro Sony',
      'Jogo Grand Theft Auto GTA VI',
      'Fonte MACH1 EMPOWER 1250W',
      'Placa de vídeo RX 7600',
      'Cadeira Gamer ThunderX3',
      'Monitor LG UltraGear',
    ].map((t, i) => rec({ title: t, url: `https://www.kabum.com.br/produto/${i}/x` }))
    const { products } = normalizeRecords(promos, {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })

    const v = computeVerdict({ ...base, resultCount: products.length, products, query: 'ssd 1tb' })
    expect(v.status).toBe('broken')
    expect(v.reason).toBe('irrelevant_results')
    expect(v.detail).toMatch(/redirecting|wrong list/)
  })

  it('accepts a relevant result set', () => {
    const items = ['SSD 1TB NVMe', 'SSD Kingston 1TB', 'SSD WD Blue 1TB', 'SSD Crucial 1TB', 'SSD Samsung 1TB']
      .map((t, i) => rec({ title: t, url: `https://x.com.br/p/${i}` }))
    const { products } = normalizeRecords(items, {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    const v = computeVerdict({ ...base, resultCount: products.length, products, query: 'ssd 1tb' })
    expect(v.status).toBe('ok')
  })

  it('can be disabled for stores whose catalogue legitimately misses a query', () => {
    const items = ['Console PlayStation 5', 'Jogo GTA VI', 'Fonte 1250W', 'Placa RX 7600', 'Monitor LG']
      .map((t, i) => rec({ title: t, url: `https://x.com.br/p/${i}` }))
    const { products } = normalizeRecords(items, {
      capture,
      strategy: 'embeddedJson',
      required: [...required],
    })
    const v = computeVerdict({
      resultCount: products.length,
      nullRates: {},
      expect: { minResults: 5, required: [...required], minQueryRelevance: 0 },
      products,
      query: 'ssd 1tb',
    })
    expect(v.status).toBe('ok')
  })

  it('degrades when a required field is mostly missing', () => {
    const v = computeVerdict({
      resultCount: 10,
      nullRates: { priceBrl: 0.5 },
      expect: { minResults: 5, required: [...required] },
    })
    expect(v.status).toBe('degraded')
    expect(v.detail).toContain('priceBrl')
  })
})

describe('computeVerdict — genuinely empty vs broken', () => {
  const base = { nullRates: {}, expect: { minResults: 5, required: [...required] } }

  it('treats zero results as an answer when the reader located its target', () => {
    // KaBuM! asked for trainers: the declared JSON path resolves to an empty array. An
    // electronics shop not stocking shoes must not be reported as a broken parser.
    const v = computeVerdict({ ...base, resultCount: 0, located: true })
    expect(v.status).toBe('ok')
    expect(v.resultCount).toBe(0)
    expect(v.detail).toMatch(/não tem resultados/)
  })

  it('accepts the store saying so in its own words', () => {
    const v = computeVerdict({ ...base, resultCount: 0, emptyMarkerSeen: true })
    expect(v.status).toBe('ok')
  })

  it('still calls zero results broken without positive evidence', () => {
    const v = computeVerdict({ ...base, resultCount: 0, located: false })
    expect(v.status).toBe('broken')
    expect(v.reason).toBe('layout_changed')
  })

  it('does not excuse a thin-but-nonzero result set', () => {
    // Two products where five are expected is a parser losing cards, not an empty shelf.
    const v = computeVerdict({ ...base, resultCount: 2, located: true })
    expect(v.status).toBe('broken')
  })
})
