import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * Shopee Brazil.
 *
 * The obvious route is Shopee's own search API, which the page itself calls and which
 * returns every field already typed. It is closed to us: replaying
 * `/api/v4/search/search_items` from inside the logged-in page still answers
 * `403 {"error":90309999}`, because the call is signed with headers the page computes.
 * Reading it would mean intercepting the page's own response rather than issuing one,
 * which the transport layer cannot currently express.
 *
 * So the grid is parsed. As on AliExpress the price is split across unclassed spans
 * ("R$" then the digits), and the first currency amount in a card is the selling price
 * with the struck-through original after it ("R$39,56R$89,90-56%"). The card container
 * itself is stable: `shopee-search-item-result__item` is a semantic class, not a hash.
 *
 * Links are site-relative and end in `-i.<shopid>.<itemid>`, which is the listing's
 * real identity; the rest of the path is a slug that changes with the title.
 */
export const shopee = defineStore({
  id: 'shopee',
  label: 'Shopee',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://shopee.com.br',
  // Results paint after the grid mounts, and lazily as the page scrolls.
  scroll: true,
  search: ({ query, page }) => {
    const u = new URL('https://shopee.com.br/search')
    u.searchParams.set('keyword', query)
    if (page > 1) u.searchParams.set('page', String(page - 1))
    return u.toString()
  },
  ready: 'li.shopee-search-item-result__item, .shopee-search-item-result__item',
  read: [
    selectors({
      card: '.shopee-search-item-result__item',
      fields: {
        title: { any: [{ css: 'img', attr: 'alt' }, { css: '[class*="line-clamp"]' }] },
        price: { regex: /R\$\s*[\d.,]+/ },
        url: { css: 'a[href]', attr: 'href' },
        image: { css: 'img', attr: 'src' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
      // Site-relative hrefs. The `-i.<shopid>.<itemid>` tail is the stable identity —
      // the slug before it is generated from the title and changes when the seller
      // edits it, which would make the same listing look like a new product.
      urlTransform: (href) => {
        const absolute = href.startsWith('http') ? href : `https://shopee.com.br${href}`
        const match = absolute.match(/-i\.(\d+)\.(\d+)/)
        return match === null ? absolute : `https://shopee.com.br/product/${match[1]}/${match[2]}`
      },
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Grid parse: the search API is signed by the page and 403s when replayed. Price is ' +
    'read positionally from card text; the amount is split across unclassed spans.',
})
