import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * Enjoei — second-hand fashion marketplace, Vue single-page app.
 *
 * The shell arrives empty and the grid fills in client-side, so this needs the browser
 * transport with scrolling. Verified: 35 product cards rendered for "tenis vans".
 *
 * Price markup nests the current price and the struck-through original inside the same
 * `.c-product-card__price` span:
 *
 *   <span class="c-product-card__price">
 *     <span style="color:…"> R$ 901 </span>
 *     <span class="c-product-card__price-discount"> R$ 999 </span>
 *   </span>
 *
 * Reading the outer span's text would concatenate both into "R$ 901 R$ 999", which
 * parseBrl cannot make sense of. The current price is therefore read from the first
 * inner span that is not the discount element.
 *
 * Everything here is used goods by definition, so condition is fixed rather than
 * inferred from card text.
 */
export const enjoei = defineStore({
  id: 'enjoei',
  label: 'Enjoei',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.enjoei.com.br',
  search: ({ query, page }) => {
    const u = new URL('https://www.enjoei.com.br/s')
    u.searchParams.set('q', query)
    if (page > 1) u.searchParams.set('pg', String(page))
    return u.toString()
  },
  ready: '.c-product-card, [data-testid="card-image-link"]',
  // Vue grid renders progressively; without scrolling only a handful of cards exist.
  scroll: true,
  read: [
    selectors({
      card: '.c-product-card',
      fields: {
        title: {
          any: [
            { css: 'h2.c-product-card__title' },
            { css: '[data-test="div-nome-prod"]' },
            { css: 'img.c-product-card__img', attr: 'alt' },
          ],
        },
        // First price span inside the wrapper; the sibling holds the original price.
        price: { css: '.c-product-card__price > span:not(.c-product-card__price-discount)' },
        originalPrice: { css: '.c-product-card__price-discount' },
        url: { css: 'a[href^="/p/"]', attr: 'href' },
        image: { css: 'img.c-product-card__img', attr: 'src' },
        seller: { css: '.c-product-card__brand' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
      fixedCondition: 'used',
    }),
  ],
  expect: {
    minResults: 5,
    required: ['title', 'priceBrl', 'url'],
    // Titles are lowercase free text written by sellers; matching is looser here.
    minQueryRelevance: 0.2,
  },
  notes:
    'Second-hand only, so every listing is condition "used". Browser transport with ' +
    'scrolling: the Vue grid renders progressively. Verified 35 cards for "tenis vans".',
})
