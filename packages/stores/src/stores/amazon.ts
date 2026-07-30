import { defineStore } from '../define.js'
import { jsonLd } from '../read/json-ld.js'
import { selectors } from '../read/selectors.js'

/**
 * Amazon BR.
 *
 * Deliberately scraped logged out: of every store here it carries the highest
 * account-ban risk, and it answers fully over plain HTTP anyway — verified returning
 * 17 server-rendered cards with no browser involved.
 *
 * Prices come from `.a-price .a-offscreen`, which holds the complete "R$ 229,90"
 * rather than the split whole/fraction spans. The first `.a-price` in a card is the
 * product price; later ones are instalment quotes, which parseBrl rejects by design.
 */
export const amazon = defineStore({
  id: 'amazon',
  label: 'Amazon BR',
  session: 'never',
  transport: ['http', 'browser'],
  // Highest anti-bot of the set, so it does not start at cool.
  initialHeat: 'warm',
  homeUrl: 'https://www.amazon.com.br',
  search: ({ query, page }) => {
    const u = new URL('https://www.amazon.com.br/s')
    u.searchParams.set('k', query)
    if (page > 1) u.searchParams.set('page', String(page))
    return u.toString()
  },
  ready: 'div[data-component-type="s-search-result"]',
  read: [
    selectors({
      container: 'div.s-main-slot, div.s-search-results',
      card: 'div[data-component-type="s-search-result"]',

      fields: {
        // The product h2 carries the full name on aria-label; the other h2 in a card
        // is the brand line, so reading text would yield "Vans" instead of the title.
        title: {
          any: [
            { css: 'h2[aria-label]', attr: 'aria-label' },
            { css: 'h2 span.a-size-base-plus' },
            { css: 'h2' },
          ],
        },
        price: { css: 'span.a-price span.a-offscreen' },
        url: { css: 'a.a-link-normal.s-no-outline', attr: 'href' },
        image: { css: 'img.s-image', attr: 'src' },
        rating: { css: 'span.a-icon-alt' },
        reviewsCount: { css: '[aria-label*="classifica"]', attr: 'aria-label' },
      },
    }),
    jsonLd(),
  ],
  // Sponsored placements are not results: for "ssd 1tb nvme" they were returning phone
  // cases and heatsinks, which then ranked as the cheapest offers. Verified live.
  rejectTitle: /^an[úu]ncio patrocinado/i,
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Verified over plain HTTP from a residential BR IP. No login, ever. ' +
    'originalPrice is intentionally not read: the only candidate element also holds ' +
    'instalment amounts, and a wrong list price is worse than a missing one.',
})
