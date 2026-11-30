import { defineStore } from '../define.js'
import { selectors } from '../read/selectors.js'

/**
 * AliExpress Brazil.
 *
 * Every class on a result card is a build hash — `ku_ah`, `ku_e`, `hm_bt` — and the
 * price is assembled from unclassed spans, one holding "R$" and the next the digits.
 * There is nothing stable to select a price element by.
 *
 * So the price is read off the card's own text with a pattern instead: the first
 * currency amount in a card is the selling price, and the struck-through original
 * follows it ("R$359,79R$487,72 -26%"). The one class kept is
 * `search-item-card-wrapper-gallery`, which is a semantic name rather than a hash and
 * has survived across the captures taken here.
 *
 * Cards do carry two honest hooks: `a.search-card-item` for the link and
 * `img.product-img`, whose `alt` is the full product title.
 *
 * The "Novo usuário - R$127,93 OFF" badge is also currency-shaped, but it renders after
 * both prices, so first-match ordering keeps it out. `parseBrl` would reject it anyway
 * only if it looked like an instalment, which it does not — hence reading positionally
 * rather than trusting a filter downstream.
 */
export const aliexpress = defineStore({
  id: 'aliexpress',
  label: 'AliExpress',
  session: 'optional',
  transport: ['browser'],
  initialHeat: 'cool',
  homeUrl: 'https://pt.aliexpress.com',
  search: ({ query, page }) => {
    const slug = query
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const base = `https://pt.aliexpress.com/w/wholesale-${encodeURIComponent(slug)}.html`
    return page > 1 ? `${base}?page=${page}` : base
  },
  ready: '.search-item-card-wrapper-gallery, a.search-card-item',
  read: [
    selectors({
      card: '.search-item-card-wrapper-gallery',
      fields: {
        title: {
          any: [{ css: 'img.product-img', attr: 'alt' }, { css: 'h3' }, { css: 'a[title]', attr: 'title' }],
        },
        // First currency amount in the card, which is the one being charged.
        price: { regex: /R\$\s*[\d.,]+/ },
        originalPrice: { css: 'span[style*="line-through"]' },
        url: { css: 'a.search-card-item, a[href*="/item/"]', attr: 'href' },
        image: { css: 'img.product-img', attr: 'src' },
      },
      // Links come back protocol-relative and carry a tracking blob; keep the item id
      // path so the canonical URL is a stable identity.
      urlTransform: (href) => {
        const absolute = href.startsWith('//') ? `https:${href}` : href
        const match = absolute.match(/\/item\/(\d+)\.html/)
        return match === null ? absolute : `https://pt.aliexpress.com/item/${match[1]}.html`
      },
    }),
  ],
  expect: { minResults: 5, required: ['title', 'priceBrl', 'url'] },
  notes:
    'Card classes are build hashes; price is read positionally from card text because ' +
    'the amount is split across unclassed spans. Links normalised to /item/<id>.html.',
})
