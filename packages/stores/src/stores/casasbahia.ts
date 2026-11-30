import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * Casas Bahia — Next.js front end behind the same Akamai edge as Magalu.
 *
 * Two traps, both of which cost a full discovery round before being understood.
 *
 * The search URL is `/<slug>/b`, with the query hyphenated. The `/busca/<term>` form
 * that looks more obvious loads a real 350 KB page and renders JSON-LD saying
 * `"Nenhum produto encontrado"` — it is a working page for a query the site cannot
 * answer, not a block and not an error, so it reports as an empty catalogue rather than
 * a wrong URL. The `/b` form returns 13 products for the same terms.
 *
 * And like every store on this edge, it only answers a browser that was spawned as a
 * plain process rather than launched by the driver.
 *
 * Cards carry stable test ids, so selectors target those rather than the hashed CSS
 * module classes (`css-1enexmx`) beside them, which change on every deploy.
 */
export const casasbahia = defineStore({
  id: 'casasbahia',
  label: 'Casas Bahia',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://www.casasbahia.com.br',
  search: ({ query, page }) => {
    const slug = query
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const base = `https://www.casasbahia.com.br/${encodeURIComponent(slug)}/b`
    return page > 1 ? `${base}?page=${page}` : base
  },
  ready: '[data-testid="product-card-item"], [data-testid="product-card-desktop"]',
  read: [
    selectors({
      card: '[data-testid="product-card-item"]',
      fields: {
        title: { any: [{ css: 'h3' }, { css: 'img', attr: 'alt' }] },
        // The card also prints a struck-through "de R$ 246,87"; the price class holds
        // the payable one.
        price: { css: '[class*="price"]' },
        url: { css: 'a[href]', attr: 'href' },
        image: { css: 'img', attr: 'src' },
      },
      freeShippingMarker: /frete gr[áa]tis/i,
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Search URL is /<slug>/b. The /busca/<term> form renders a real page whose JSON-LD ' +
    'says "Nenhum produto encontrado" for every query — an empty answer, not a block.',
})
