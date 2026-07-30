import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * OLX — classifieds, mostly used goods.
 *
 * Cloudflare returns 403 to plain HTTP but lets real Chrome through, so this store is
 * browser-only rather than HTTP-first. Verified: 50 ad cards rendered for "tenis vans".
 *
 * The price must come from `h3.olx-adcard__price`, not from the card text: each card
 * also carries "em até 10x de R$ 149,90", and reading the instalment as the price would
 * understate every listing tenfold. parseBrl rejects instalment strings, so the failure
 * would show up as a store with no prices rather than as wrong prices — but reading the
 * right element is better than relying on that.
 */
export const olx = defineStore({
  id: 'olx',
  label: 'OLX',
  session: 'optional',
  // Cloudflare blocks the cheap path outright; do not waste a request on it.
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.olx.com.br',
  search: ({ query, page }) => {
    const u = new URL('https://www.olx.com.br/brasil')
    u.searchParams.set('q', query)
    if (page > 1) u.searchParams.set('o', String(page))
    return u.toString()
  },
  ready: 'section.olx-adcard, a[data-testid="adcard-link"]',
  read: [
    selectors({
      card: 'section.olx-adcard',
      fields: {
        title: {
          any: [
            { css: 'h2.olx-adcard__title' },
            { css: 'a[data-testid="adcard-link"]', attr: 'title' },
          ],
        },
        price: { css: 'h3.olx-adcard__price' },
        url: { css: 'a[data-testid="adcard-link"]', attr: 'href' },
        image: { css: 'img', attr: 'src' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
      // Classifieds: most listings are second-hand unless the seller says otherwise.
      usedMarker: /\b(usado|semi\s*novo|seminovo)\b/i,
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Browser only: Cloudflare 403s plain HTTP. Verified 50 cards rendered via real Chrome. ' +
    'Price comes from h3.olx-adcard__price to avoid the instalment line in the same card.',
})
