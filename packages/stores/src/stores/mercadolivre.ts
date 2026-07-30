import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * Mercado Livre — the largest marketplace in Brazil.
 *
 * Plain HTTP redirects to /gz/account-verification, but real Chrome renders results
 * with no login at all, so this is browser transport and `session: 'optional'` rather
 * than the `required` the original design assumed. Verified: 60 cards for
 * "tenis vans half cab", logged out.
 *
 * Two details matter here:
 *
 * Promoted cards link through click1.mercadolivre.com.br/mclics/..., which carries no
 * stable product identity. The listing URL is therefore rebuilt from the MLB item id
 * (present either in the tracker's `item_id` parameter or directly in an organic href),
 * so canonical-URL dedupe and price history key on the product rather than on an opaque
 * signed redirect.
 *
 * Prices split reais and centavos across two elements — `andes-money-amount__fraction`
 * and `__cents` — and the previous price uses the same class inside an <s>. The current
 * price is scoped to `.poly-price__current` so the struck-through price is never read
 * as the selling price.
 */
const MLB_ID = /(?:item_id(?:%3A|=|:)|\/)(MLB-?\d{6,})/i

export const mercadolivre = defineStore({
  id: 'mercadolivre',
  label: 'Mercado Livre',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.mercadolivre.com.br',
  loginUrl: 'https://www.mercadolivre.com.br/hub',
  search: ({ query, page }) => {
    const slug = query.trim().replace(/\s+/g, '-')
    const base = `https://lista.mercadolivre.com.br/${encodeURIComponent(slug)}`
    // Mercado Livre paginates by result offset, 50 per page, as a path segment.
    return page > 1 ? `${base}_Desde_${(page - 1) * 50 + 1}` : base
  },
  ready: 'li.ui-search-layout__item, .poly-card',
  read: [
    selectors({
      container: 'ol.ui-search-layout, .ui-search-results, main',
      card: 'li.ui-search-layout__item',
      fields: {
        title: {
          any: [{ css: 'a.poly-component__title' }, { css: 'h3.poly-component__title-wrapper' }],
        },
        // Scope to the current price: the previous price reuses the same classes.
        price: {
          css: '.poly-price__current .andes-money-amount__fraction',
          centsCss: '.poly-price__current .andes-money-amount__cents',
        },
        originalPrice: {
          css: 's.andes-money-amount--previous .andes-money-amount__fraction',
          centsCss: 's.andes-money-amount--previous .andes-money-amount__cents',
        },
        url: { css: 'a.poly-component__title', attr: 'href' },
        image: { css: 'img.poly-component__picture', attr: 'src' },
        seller: { css: '.poly-component__seller' },
        rating: { css: '.poly-reviews__rating, .poly-component__review-compacted .polylabel-label' },
        reviewsCount: { css: '.poly-reviews__total' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
      usedMarker: /\busado\b/i,
      urlTransform: (href) => {
        const id = href.match(MLB_ID)?.[1]
        if (id !== undefined) {
          const normalized = id.toUpperCase().replace(/^MLB-?/, '')
          return `https://produto.mercadolivre.com.br/MLB-${normalized}`
        }
        // An href with no recoverable item id cannot be an identity; drop the record
        // rather than key price history on a click tracker.
        return /^https?:\/\/(?:produto|www|lista)\.mercadolivre\.com\.br\//i.test(href) ? href : null
      },
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Browser only (HTTP redirects to account verification). No login needed for search. ' +
    'Listing URLs are rebuilt from the MLB item id so promoted click-tracker links do ' +
    'not become product identities.',
})
