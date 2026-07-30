import { defineStore } from '../define.js'
import { embeddedJson } from '../read/embedded-json.js'
import { jsonLd } from '../read/json-ld.js'

/**
 * KaBuM! — electronics and hardware.
 *
 * Two things here were learned the hard way and are worth keeping written down.
 *
 * The search URL is path-based: /busca/<slug>. The query-string form, /busca?query=…,
 * returns HTTP 200 and silently redirects to the homepage, whose __NEXT_DATA__ carries
 * a promotions carousel at props.pageProps.offers.products. An adapter pointed there
 * returns 15 well-formed, entirely irrelevant products for every query and reports
 * itself healthy — which is what the relevance gate in computeVerdict now catches.
 *
 * Real results live at props.pageProps.data.catalogServer.data (verified: 60 items for
 * "ssd 1tb", over plain HTTP with no browser). Items ship no URL, so the listing link
 * is composed from `code` and `friendlyName`.
 */
export const kabum = defineStore({
  id: 'kabum',
  label: 'KaBuM!',
  session: 'optional',
  transport: ['http', 'browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.kabum.com.br',
  search: ({ query, page }) => {
    const slug = query
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const base = `https://www.kabum.com.br/busca/${encodeURIComponent(slug)}`
    return page > 1 ? `${base}?page_number=${page}` : base
  },
  ready: 'main',
  read: [
    embeddedJson({
      source: '__NEXT_DATA__',
      at: 'props.pageProps.data.catalogServer.data',
      urlFrom: (item) => {
        const code = item['code']
        const slug = item['friendlyName']
        if (typeof code !== 'number' && typeof code !== 'string') return null
        if (typeof slug !== 'string' || slug === '') return null
        return `https://www.kabum.com.br/produto/${code}/${slug}`
      },
      map: {
        title: 'name',
        // priceWithDiscount is what the shopper pays; price is before discount.
        price: ['priceWithDiscount', 'price'],
        originalPrice: 'oldPrice',
        url: 'friendlyName',
        image: ['thumbnail', 'image'],
        seller: 'sellerName',
        rating: 'averageRating',
        reviewsCount: 'ratingCount',
        inStock: 'available',
        freeShipping: 'flags.isFreeShipping',
      },
      keep: (item) => item['name'] !== undefined && item['code'] !== undefined,
    }),
    jsonLd(),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Electronics only. Verified over plain HTTP: 60 products for "ssd 1tb" at ' +
    'props.pageProps.data.catalogServer.data. Do not use the ?query= URL form.',
})
