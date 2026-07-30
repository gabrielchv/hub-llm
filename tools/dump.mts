/** Authoring-time: save a page fetched over plain HTTP for inspection. */
import { writeFile } from 'node:fs/promises'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
const [url, out] = [process.argv[2]!, process.argv[3]!]
const res = await fetch(url, {
  headers: {
    'user-agent': UA, accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
    'accept-language': 'pt-BR,pt;q=0.9', 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none', 'upgrade-insecure-requests': '1',
  }, redirect: 'follow',
})
const html = await res.text()
await writeFile(out, html, 'utf8')
console.log(res.status, html.length, out)
