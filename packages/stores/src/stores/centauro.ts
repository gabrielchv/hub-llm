import { defineStore } from '../define.js'
import { embeddedJson } from '../read/embedded-json.js'
import { jsonLd } from '../read/json-ld.js'

/**
 * Centauro — sports and footwear, VTEX IO front end.
 *
 * Results ship inside __NEXT_DATA__, but under an SWR cache key that embeds the search
 * term itself:
 *
 *   props.pageProps.fallback['#term:"tenis-vans",storeId:"",sorting:"Relevance",…'].products
 *
 * That key cannot be written down, which is what the `*` wildcard segment in atPath is
 * for — `props.pageProps.fallback.*.products` stays a declared path rather than a
 * heuristic scan of the blob.
 *
 * Verified: 28 products for "tenis vans". Plain HTTP is 403; real Chrome renders fine.
 * The price read is `price`, the regular selling price — deliberately not `pixPrice`,
 * which is a discounted payment method, nor `installment.price`.
 */
export const centauro = defineStore({
  id: 'centauro',
  label: 'Centauro',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.centauro.com.br',
  search: ({ query, page }) => {
    const u = new URL('https://www.centauro.com.br/busca')
    u.searchParams.set('q', query)
    if (page > 1) u.searchParams.set('page', String(page))
    return u.toString()
  },
  ready: 'script#__NEXT_DATA__',
  read: [
    embeddedJson({
      source: '__NEXT_DATA__',
      at: 'props.pageProps.fallback.*.products',
      urlPrefix: 'https://www.centauro.com.br',
      map: {
        title: ['name', 'seo.productName'],
        price: 'price',
        originalPrice: 'oldPrice',
        url: 'url',
        image: ['image.default', 'medias[0].url'],
        seller: 'details.sellerName',
      },
      keep: (item) => item['status'] !== 'unavailable',
    }),
    jsonLd(),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Browser only (HTTP 403). Reads the regular `price`, not pixPrice or installment.price.',
})
