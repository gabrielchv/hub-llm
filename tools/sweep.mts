/** Authoring-time sweep: which stores answer over plain HTTP, and with what. */
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'

const Q = 'vans half cab'
const enc = encodeURIComponent(Q)
const dash = Q.replace(/\s+/g, '-')

const TARGETS: Array<[string, string]> = [
  ['mercadolivre', `https://lista.mercadolivre.com.br/${dash}`],
  ['amazon', `https://www.amazon.com.br/s?k=${enc}`],
  ['magalu', `https://www.magazineluiza.com.br/busca/${enc}/`],
  ['americanas', `https://www.americanas.com.br/busca/${enc}`],
  ['casasbahia', `https://www.casasbahia.com.br/${dash}/b`],
  ['shopee', `https://shopee.com.br/search?keyword=${enc}`],
  ['aliexpress', `https://pt.aliexpress.com/w/wholesale-${dash}.html`],
  ['netshoes', `https://www.netshoes.com.br/busca?q=${enc}`],
  ['centauro', `https://www.centauro.com.br/busca?q=${enc}`],
  ['kabum', `https://www.kabum.com.br/busca?page_number=1&query=${enc}`],
  ['enjoei', `https://www.enjoei.com.br/s?q=${enc}`],
  ['olx', `https://www.olx.com.br/brasil?q=${enc}`],
]

for (const [id, url] of TARGETS) {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 20_000)
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'sec-ch-ua': '"Chromium";v="151", "Not=A?Brand";v="24", "Google Chrome";v="151"',
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': '"Linux"',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'none',
        'upgrade-insecure-requests': '1',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    const html = await res.text()
    const nextData = /<script id="__NEXT_DATA__"[^>]*>/.test(html)
    const ldjson = (html.match(/application\/ld\+json/g) ?? []).length
    const runParams = /window\.runParams\s*=/.test(html)
    const apollo = /__APOLLO_STATE__|window\.__INITIAL_STATE__|__NUXT__/.test(html)
    const blocked = /captcha|robot|Não é possível acessar|Access Denied|datadome|unusual traffic/i.test(
      html.slice(0, 60_000),
    )
    console.log(
      [
        id.padEnd(13),
        String(res.status).padEnd(4),
        `${String(Math.round(html.length / 1024)).padStart(5)}kb`,
        nextData ? 'NEXT' : '    ',
        runParams ? 'RUNP' : '    ',
        apollo ? 'STATE' : '     ',
        `ld:${ldjson}`.padEnd(6),
        blocked ? 'BLOCKED' : '',
      ].join(' '),
    )
  } catch (e) {
    console.log(id.padEnd(13), 'ERR ', (e as Error).name)
  } finally {
    clearTimeout(t)
  }
}
