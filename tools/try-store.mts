/** Authoring-time: run the real fetch path for a store and dump what came back. */
import { writeFile } from 'node:fs/promises'
import { getStore } from '@hub/stores'
import { fetchStorePage } from '@hub/scrape'
import { createRuntime } from '../apps/worker/src/runtime.js'
const S = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/aa601ddd-9cbb-4acb-a825-99b499fd14a8/scratchpad'
const store = getStore(process.argv[2]!)!
const query = process.argv[3]!
const { browser, pacer } = createRuntime()
const r = await fetchStorePage(store, { query, page: 1 }, { browser, pacer })
console.log('attempts:', JSON.stringify(r.attempts))
console.log('verdict:', JSON.stringify(r.parse.verdict).slice(0, 300))
console.log('diagnostics:', r.parse.diagnostics)
const html = r.capture.html ?? ''
console.log('bytes:', html.length, 'finalUrl:', r.capture.finalUrl.slice(0, 120))
console.log('title:', (html.match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim())
await writeFile(`${S}/${store.id}.worker.html`, html, 'utf8')
await browser.close()
