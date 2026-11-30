import { defineStore } from '../define.js'
import { embeddedJson } from '../read/embedded-json.js'

/**
 * Magazine Luiza — Next.js front end behind Akamai.
 *
 * Reachable only because the browser is spawned as a plain process and attached to over
 * CDP; a driver-launched Chrome gets Akamai's denial page served as HTTP 200, with no
 * status code to tell you so. See the header of packages/scrape/src/browser.ts.
 *
 * Results ship in __NEXT_DATA__ at props.pageProps.data.search.products — verified: 39
 * products for "tenis vans". Reading that rather than the grid matters here more than
 * usual, because the visible card renders the instalment line first ("2x de R$ 72,45")
 * and a selector rule that drifts onto it would understate every product by half.
 *
 * Items ship `url: null` and a `path`, so the listing link is composed from the path.
 *
 * On price: the object carries price/fullPrice/bestPrice plus
 * `paymentMethodDescription: "no Pix"`. On every product observed the three were equal,
 * so the evidence does not separate the Pix price from the card price. `price` is used —
 * the headline number the shopper is shown — and `fullPrice` is treated as the
 * before-discount reference. If a Pix-discounted product later shows them diverging,
 * this is the line to revisit.
 */
export const magalu = defineStore({
  id: 'magalu',
  label: 'Magazine Luiza',
  session: 'optional',
  // Plain HTTP gets the Akamai page; there is nothing to try before the browser.
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.magazineluiza.com.br',
  search: ({ query, page }) => {
    // Path-based search with `+` between terms, the form the site's own box produces.
    const terms = query.trim().split(/\s+/).map(encodeURIComponent).join('+')
    const base = `https://www.magazineluiza.com.br/busca/${terms}/`
    return page > 1 ? `${base}?page=${page}` : base
  },
  ready: 'script#__NEXT_DATA__',
  read: [
    embeddedJson({
      source: '__NEXT_DATA__',
      at: 'props.pageProps.data.search.products',
      urlPrefix: 'https://www.magazineluiza.com.br',
      map: {
        title: 'title',
        price: ['price.price', 'price.bestPrice'],
        originalPrice: 'price.fullPrice',
        url: 'path',
        image: 'image',
        seller: 'seller.description',
        rating: 'rating.score',
        reviewsCount: 'rating.count',
        inStock: 'available',
      },
      keep: (item) => item['available'] !== false,
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Browser only: Akamai serves a denial page as HTTP 200 to a driver-launched Chrome. ' +
    'Reads __NEXT_DATA__ rather than the grid, whose first price line is the instalment.',
})
