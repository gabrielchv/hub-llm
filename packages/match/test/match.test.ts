import { describe, expect, it } from 'vitest'
import type { Product } from '@hub/schema'
import {
  ambiguousPairs,
  compareByTotal,
  decideMatch,
  filterByQuery,
  groupProducts,
  titleSimilarity,
  totalLandedBrl,
} from '@hub/match'

function product(over: Partial<Product> = {}): Product {
  return {
    storeId: 'amazon',
    title: 'Tênis Vans Old Skool Preto VN000D3HY28',
    priceBrl: 399.9,
    originalPriceBrl: null,
    shippingBrl: null,
    freeShipping: null,
    url: 'https://www.amazon.com.br/dp/B0001',
    canonicalUrl: 'https://www.amazon.com.br/dp/B0001',
    image: null,
    seller: null,
    rating: null,
    reviewsCount: null,
    inStock: null,
    condition: 'new',
    modelCode: 'VN000D3HY28',
    sourceStrategy: 'selectors',
    capturedAt: '2026-07-30T00:00:00.000Z',
    ...over,
  }
}

describe('totalLandedBrl', () => {
  it('adds shipping to the item price', () => {
    expect(totalLandedBrl(product({ priceBrl: 100, shippingBrl: 19.9 }))).toBe(119.9)
  })

  it('is null when shipping is unknown, never optimistic', () => {
    // A store that hides freight until checkout must not be ranked as cheapest.
    expect(totalLandedBrl(product({ priceBrl: 100, shippingBrl: null }))).toBeNull()
  })

  it('treats free shipping as zero', () => {
    expect(totalLandedBrl(product({ priceBrl: 100, shippingBrl: 0 }))).toBe(100)
  })
})

describe('compareByTotal', () => {
  it('ranks by total, not sticker price', () => {
    const cheapItemExpensiveFreight = product({ priceBrl: 100, shippingBrl: 60 })
    const dearItemFreeFreight = product({ priceBrl: 130, shippingBrl: 0 })
    const sorted = [cheapItemExpensiveFreight, dearItemFreeFreight].sort(compareByTotal)
    expect(sorted[0]?.priceBrl).toBe(130)
  })

  it('puts known totals before unknown shipping', () => {
    const known = product({ priceBrl: 200, shippingBrl: 0 })
    const unknown = product({ priceBrl: 150, shippingBrl: null })
    expect([unknown, known].sort(compareByTotal)[0]?.shippingBrl).toBe(0)
  })
})

describe('decideMatch', () => {
  it('matches the same listing URL outright', () => {
    const d = decideMatch(product(), product({ storeId: 'magalu' }))
    expect(d.same).toBe(true)
    expect(d.basis).toBe('canonical_url')
  })

  it('matches on part number across stores', () => {
    const a = product({ title: 'Tênis Vans Old Skool Preto VN000D3HY28' })
    const b = product({
      storeId: 'centauro',
      title: 'Tenis Vans Old Skool unissex VN000D3HY28 preto',
      canonicalUrl: 'https://www.centauro.com.br/p/1',
      url: 'https://www.centauro.com.br/p/1',
      priceBrl: 349,
    })
    const d = decideMatch(a, b)
    expect(d.same).toBe(true)
    expect(d.basis).toBe('model_code')
  })

  it('separates different part numbers even when titles look alike', () => {
    const a = product({ modelCode: 'VN000D3HY28' })
    const b = product({
      storeId: 'centauro',
      modelCode: 'VN0A38G1VRU',
      canonicalUrl: 'https://www.centauro.com.br/p/2',
    })
    expect(decideMatch(a, b).same).toBe(false)
  })

  it('falls back to title plus price proximity', () => {
    const a = product({ modelCode: null, title: 'Tênis Vans Knu Skool Black White 42' })
    const b = product({
      storeId: 'olx',
      modelCode: null,
      title: 'tenis vans knu skool black white tam 42',
      canonicalUrl: 'https://www.olx.com.br/p/3',
      priceBrl: 380,
    })
    const d = decideMatch(a, b)
    expect(d.same).toBe(true)
    expect(d.basis).toBe('title')
  })

  it('declines to guess when titles differ, leaving it for judgement', () => {
    const a = product({ modelCode: null, title: 'Tênis Vans Old Skool' })
    const b = product({
      storeId: 'kabum',
      modelCode: null,
      title: 'SSD Kingston NV3 1TB',
      canonicalUrl: 'https://www.kabum.com.br/p/4',
    })
    const d = decideMatch(a, b)
    expect(d.same).toBe(false)
    expect(d.basis).toBe('none')
  })

  it('does not merge on title alone when prices are far apart', () => {
    const a = product({ modelCode: null, title: 'Tênis Vans Old Skool Preto', priceBrl: 400 })
    const b = product({
      storeId: 'olx',
      modelCode: null,
      title: 'Tênis Vans Old Skool Preto',
      canonicalUrl: 'https://www.olx.com.br/p/5',
      priceBrl: 90,
    })
    // A tenth of the price is a different product, a fake, or a parts listing.
    expect(decideMatch(a, b).same).toBe(false)
  })
})

describe('titleSimilarity', () => {
  it('ignores filler words that every listing shares', () => {
    expect(titleSimilarity('Tênis masculino de corrida Nike', 'Tênis masculino Nike corrida')).toBe(1)
  })
})

describe('groupProducts', () => {
  it('groups the same product across stores and ranks by best total', () => {
    const groups = groupProducts([
      product({ storeId: 'amazon', priceBrl: 399.9, shippingBrl: 20 }),
      product({
        storeId: 'centauro',
        canonicalUrl: 'https://www.centauro.com.br/p/1',
        url: 'https://www.centauro.com.br/p/1',
        priceBrl: 349,
        shippingBrl: 0,
      }),
      product({
        storeId: 'kabum',
        canonicalUrl: 'https://www.kabum.com.br/p/9',
        url: 'https://www.kabum.com.br/p/9',
        title: 'SSD Kingston NV3 1TB',
        modelCode: 'SNV3S1000G',
        priceBrl: 500,
        shippingBrl: 0,
      }),
    ])

    expect(groups).toHaveLength(2)
    const vans = groups.find((g) => g.key.includes('VN000D3HY28'))
    expect(vans?.products).toHaveLength(2)
    expect(vans?.bestTotalBrl).toBe(349)
    // Cheapest group first.
    expect(groups[0]?.bestTotalBrl).toBe(349)
  })

  it('flags a group whose shipping is not fully known', () => {
    const groups = groupProducts([product({ shippingBrl: null })])
    expect(groups[0]?.shippingUnknown).toBe(true)
    expect(groups[0]?.bestTotalBrl).toBeNull()
  })

  it('never merges two listings from the same store into one group', () => {
    const groups = groupProducts([
      product({ modelCode: null, canonicalUrl: 'https://a/1', title: 'Tênis Vans Old Skool 42' }),
      product({ modelCode: null, canonicalUrl: 'https://a/2', title: 'Tênis Vans Old Skool 42' }),
    ])
    expect(groups).toHaveLength(2)
  })
})

describe('ambiguousPairs', () => {
  it('surfaces plausible-but-undecided cross-store pairs only', () => {
    const pairs = ambiguousPairs([
      product({ modelCode: null, title: 'Tênis Vans Old Skool Preto 42', priceBrl: 400 }),
      product({
        storeId: 'olx',
        modelCode: null,
        title: 'Tênis Vans Old Skool Preto 42 usado',
        canonicalUrl: 'https://www.olx.com.br/p/1',
        priceBrl: 120,
      }),
      product({
        storeId: 'kabum',
        modelCode: null,
        title: 'Teclado mecânico Redragon',
        canonicalUrl: 'https://www.kabum.com.br/p/2',
        priceBrl: 250,
      }),
    ])
    expect(pairs).toHaveLength(1)
    expect(pairs[0]?.[2].basis).toBe('none')
  })
})

describe('filterByQuery', () => {
  const item = (title: string) => ({ title })

  it('hides listings that share no word with the query', () => {
    // Observed live: Americanas answers "tenis vans" with table-tennis kits, a gift card
    // and Hot Wheels toys — parsed correctly, genuinely in its results gallery, useless.
    const { kept, hidden } = filterByQuery(
      [
        item('Tênis Vans Old Skool Preto'),
        item('Kit de Tênis de Mesa Vollo com 2 Raquetes'),
        item('Gift Card VANS'),
        item('Skate de Dedo Hot Wheels com Tênis Removível'),
      ],
      'tenis vans half cab 40',
    )
    // "tenis" is a stopword — it appears in half the catalogue and carries no signal — so
    // the table-tennis kit and the Hot Wheels toy go, while both genuine Vans items stay.
    // The gift card surviving is correct: it really is a Vans product.
    expect(kept.map((k) => k.title)).toEqual(['Tênis Vans Old Skool Preto', 'Gift Card VANS'])
    expect(hidden).toBe(2)
  })

  it('removes items sharing nothing with the query', () => {
    const { kept, hidden } = filterByQuery(
      [item('SSD Kingston NV3 1TB'), item('Cadeira Gamer ThunderX3'), item('Geladeira Brastemp')],
      'ssd 1tb nvme',
    )
    expect(kept).toHaveLength(1)
    expect(hidden).toBe(2)
  })

  it('keeps everything rather than showing nothing', () => {
    const { kept, hidden } = filterByQuery([item('Cadeira Gamer')], 'ssd 1tb nvme')
    expect(kept).toHaveLength(1)
    expect(hidden).toBe(0)
  })

  it('does nothing when the query has no meaningful tokens', () => {
    const { kept, hidden } = filterByQuery([item('Cadeira Gamer')], 'de a')
    expect(kept).toHaveLength(1)
    expect(hidden).toBe(0)
  })

  it('requires the measurement in the query, not just the noun', () => {
    // Observed live: "kettlebell 32kg" returned 4 kg, 6 kg and 8 kg kettlebells. Every one
    // shares "kettlebell" with the query, and the number is the entire question.
    const { kept, hidden } = filterByQuery(
      [
        item('Kettlebell Pintado 32kg Musculação Crossfit Condicionamento'),
        item('Kettlebell Emborrachado - 4kg - Preto'),
        item('Kettlebell 6kg em Polietileno de Alta Densidade'),
        item('Kettlebell emborrachado 20kg'),
      ],
      'kettlebell 32kg',
    )
    expect(kept.map((k) => k.title)).toEqual([
      'Kettlebell Pintado 32kg Musculação Crossfit Condicionamento',
    ])
    expect(hidden).toBe(3)
  })

  it('matches a measurement however the listing spaces or spells it', () => {
    const { kept } = filterByQuery(
      [
        item('Kettlebell 32 Kg Ferro Fundido'),
        item('Kettlebell de 32 quilos'),
        item('Kettlebell 32kg emborrachado'),
        item('Kettlebell 16kg'),
      ],
      'kettlebell 32kg',
    )
    expect(kept).toHaveLength(3)
  })

  it('drops classifieds advertising a rate instead of a price', () => {
    // These sort to the very top: R$ 7,00 is a correct parse of a per-kilo rate.
    const { kept, hidden } = filterByQuery(
      [
        item('Kettlebell e itens fitness R$7 o quilo'),
        item('KETTLEBELL PINTADO FERRO FUNDIDO PRETO R$ 12 o KG'),
        item('Kettlebell 32kg Pintado'),
      ],
      'kettlebell 32kg',
    )
    expect(kept.map((k) => k.title)).toEqual(['Kettlebell 32kg Pintado'])
    expect(hidden).toBe(2)
  })

  it('keeps a weak answer rather than none when the spec matches nothing', () => {
    const { kept, hidden } = filterByQuery(
      [item('Kettlebell 4kg'), item('Kettlebell 6kg')],
      'kettlebell 32kg',
    )
    expect(kept).toHaveLength(2)
    expect(hidden).toBe(0)
  })

  it('still drops unit-priced ads when the spec rule has to relax', () => {
    const { kept } = filterByQuery(
      [item('Kettlebell 4kg'), item('Kettlebell fitness R$ 12 o quilo')],
      'kettlebell 32kg',
    )
    expect(kept.map((k) => k.title)).toEqual(['Kettlebell 4kg'])
  })
})
