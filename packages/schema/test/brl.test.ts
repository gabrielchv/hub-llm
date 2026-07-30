import { describe, expect, it } from 'vitest'
import { formatBrl, parseBrl } from '@hub/schema'

describe('parseBrl', () => {
  it('parses pt-BR grouped decimals', () => {
    expect(parseBrl('1.299,90')).toBe(1299.9)
    expect(parseBrl('R$ 1.299,90')).toBe(1299.9)
    expect(parseBrl('R$1.234.567,89')).toBe(1234567.89)
  })

  it('parses plain decimals', () => {
    expect(parseBrl('89,90')).toBe(89.9)
    expect(parseBrl('R$ 89,90')).toBe(89.9)
    expect(parseBrl('89.90')).toBe(89.9)
  })

  it('treats a lone three-digit group as thousands', () => {
    expect(parseBrl('1.299')).toBe(1299)
    expect(parseBrl('1,299')).toBe(1299)
  })

  it('parses integers', () => {
    expect(parseBrl('1299')).toBe(1299)
    expect(parseBrl(1299)).toBe(1299)
    expect(parseBrl('R$ 1299')).toBe(1299)
  })

  it('reads the last separator as the decimal separator, so en-US also works', () => {
    expect(parseBrl('1,299.90')).toBe(1299.9)
  })

  it('rejects installment quotes rather than reporting the installment as the price', () => {
    expect(parseBrl('12x de 49,90')).toBeNull()
    expect(parseBrl('em 10x R$ 99,00 sem juros')).toBeNull()
    expect(parseBrl('3 x 45,00')).toBeNull()
  })

  it('rejects non-prices', () => {
    expect(parseBrl(null)).toBeNull()
    expect(parseBrl(undefined)).toBeNull()
    expect(parseBrl('')).toBeNull()
    expect(parseBrl('   ')).toBeNull()
    expect(parseBrl('sem preço')).toBeNull()
    expect(parseBrl('R$')).toBeNull()
    expect(parseBrl(0)).toBeNull()
    expect(parseBrl('0,00')).toBeNull()
    expect(parseBrl(-5)).toBeNull()
    expect(parseBrl({})).toBeNull()
    expect(parseBrl(Number.NaN)).toBeNull()
  })

  it('tolerates non-breaking and narrow spaces from scraped markup', () => {
    expect(parseBrl('R$ 1.299,90')).toBe(1299.9)
    expect(parseBrl('R$ 89,90')).toBe(89.9)
  })

  it('rounds to centavos', () => {
    expect(parseBrl(10.005)).toBe(10.01)
    expect(parseBrl('1.234,567')).toBe(1234.57)
  })

  it('reads a lone comma with three digits as grouping, per the documented rule', () => {
    // Ambiguous by nature; the rule is fixed so behaviour is predictable.
    // Three-decimal prices do not occur here, comma-grouped thousands do.
    expect(parseBrl('10,004')).toBe(10004)
  })

  it('formats for display', () => {
    expect(formatBrl(1299.9).replace(/ /g, ' ')).toBe('R$ 1.299,90')
    expect(formatBrl(null)).toBe('—')
  })
})
