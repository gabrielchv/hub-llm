import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * Americanas — VTEX FastStore front end.
 *
 * The /busca/<term> URL redirects to /s?q=<term>; the canonical form is used directly.
 * Results render client-side, so this is browser transport: plain HTTP returns the
 * shell with a section list and no products.
 *
 * Cards are scoped to the results gallery on purpose. The page also renders
 * recommendation shelves whose cards use identical markup, and reading unscoped would
 * mix "Kit de Tênis de Mesa" into a search for Vans trainers — plausible, well-formed
 * and wrong. Class names here are hashed CSS modules, so selectors target stable
 * attributes (`ins-product-id`, `title`) and match hashed classes by prefix only.
 */
export const americanas = defineStore({
  id: 'americanas',
  label: 'Americanas',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.americanas.com.br',
  search: ({ query, page }) => {
    const u = new URL('https://www.americanas.com.br/s')
    u.searchParams.set('q', query)
    if (page > 1) u.searchParams.set('page', String(page - 1))
    return u.toString()
  },
  ready: '[data-testid="product-gallery"] a[ins-product-id], a[ins-product-id]',
  read: [
    selectors({
      container: '[data-testid="product-gallery"], [data-testid="fs-list"]',
      card: 'a[ins-product-id]',
      fields: {
        title: {
          any: [{ css: 'h3[title]', attr: 'title' }, { css: 'h3' }],
        },
        price: { css: 'p[class*="productPrice"]' },
        url: { attr: 'href' },
        image: { css: 'img', attr: 'src' },
        rating: { css: '.avg-rating' },
        reviewsCount: { css: '.review-count-full, .review-count' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Browser only: results are client-rendered. Cards scoped to the results gallery so ' +
    'recommendation shelves with identical markup cannot leak into results.',
})
