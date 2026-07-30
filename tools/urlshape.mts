/** Authoring-time: which candidate search-URL shape actually returns results? */
const UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36'
for (const url of process.argv.slice(2)) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'pt-BR,pt;q=0.9' }, redirect: 'follow' })
    const t = await res.text()
    const title = (t.match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i)?.[1] ?? '').replace(/\s+/g,' ').trim()
    console.log(`${res.status} ${String(Math.round(t.length/1024)).padStart(5)}kb  final=${res.url.slice(0,80)}`)
    console.log(`        title="${title.slice(0,80)}"`)
  } catch (e) { console.log('ERR', (e as Error).message.slice(0,60), url) }
}
