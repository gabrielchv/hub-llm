import { describe, expect, it } from 'vitest'
import {
  absoluteUrl,
  atPath,
  canonicalUrl,
  extractModelCode,
  normalizeTitle,
  parseCount,
  parseRating,
  tidy,
} from '@hub/schema'

describe('canonicalUrl', () => {
  it('strips tracking params, fragments and trailing slash', () => {
    expect(
      canonicalUrl('https://www.Magazineluiza.com.br/p/123/?utm_source=x&gclid=y#reviews'),
    ).toBe('https://www.magazineluiza.com.br/p/123')
  })

  it('keeps meaningful params, sorted for stability', () => {
    expect(canonicalUrl('https://x.com.br/s?b=2&a=1')).toBe('https://x.com.br/s?a=1&b=2')
  })

  it('collapses two tracking variants of the same listing to one identity', () => {
    const a = canonicalUrl('https://produto.mercadolivre.com.br/MLB-123?pos=1&tracking_id=aa')
    const b = canonicalUrl('https://produto.mercadolivre.com.br/MLB-123?pos=9&tracking_id=zz')
    expect(a).toBe(b)
  })

  it('returns the input trimmed when it is not a URL', () => {
    expect(canonicalUrl('not a url')).toBe('not a url')
  })
})

describe('normalizeTitle', () => {
  it('strips accents, case and punctuation', () => {
    expect(normalizeTitle('Tênis Vans Half-Cab (Preto), 40')).toBe('tenis vans half cab preto 40')
  })
})

describe('extractModelCode', () => {
  it('finds manufacturer part numbers', () => {
    expect(extractModelCode('Tenis Vans Half Cab VN0A38IPQA6 Preto')).toBe('VN0A38IPQA6')
    expect(extractModelCode('Samsung Galaxy A54 SM-A546E 128GB')).toBe('SM-A546E')
  })

  it('ignores capacities and measurements', () => {
    expect(extractModelCode('Notebook 16GB 512GB')).toBeNull()
    expect(extractModelCode('Cabo 150CM')).toBeNull()
  })

  it('returns null when there is no code', () => {
    expect(extractModelCode('Tenis Vans Half Cab Preto')).toBeNull()
  })
})

describe('atPath', () => {
  const blob = { props: { pageProps: { data: { products: [{ title: 'a' }, { title: 'b' }] } } } }

  it('reads dotted paths', () => {
    expect(atPath(blob, 'props.pageProps.data.products')).toHaveLength(2)
  })

  it('reads array indexes', () => {
    expect(atPath(blob, 'props.pageProps.data.products[1].title')).toBe('b')
  })

  it('returns undefined for a missing path instead of throwing', () => {
    expect(atPath(blob, 'props.nope.deeper')).toBeUndefined()
    expect(atPath(null, 'a.b')).toBeUndefined()
  })
})

describe('small parsers', () => {
  it('parses counts', () => {
    expect(parseCount('1.234 avaliações')).toBe(1234)
    expect(parseCount('sem avaliações')).toBeNull()
  })

  it('parses ratings', () => {
    expect(parseRating('4,5')).toBe(4.5)
    expect(parseRating('4.5 de 5')).toBe(4.5)
    expect(parseRating('90%')).toBe(4.5)
    expect(parseRating('nada')).toBeNull()
  })

  it('tidies and resolves', () => {
    expect(tidy('  a   b \n')).toBe('a b')
    expect(tidy('   ')).toBeNull()
    expect(absoluteUrl('/p/1', 'https://x.com.br/s')).toBe('https://x.com.br/p/1')
    expect(absoluteUrl('javascript:void(0)', 'https://x.com.br')).toBeNull()
  })
})
