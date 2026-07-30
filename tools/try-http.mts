import { getStore } from '@hub/stores'
import { readCapture } from '@hub/stores'
import { httpFetch } from '@hub/scrape'
const store = getStore(process.argv[2]!)!
const url = store.search({ query: process.argv[3]!, page: 1 })
console.log('url:', url)
const cap = await httpFetch({ storeId: store.id, url, query: process.argv[3]! })
console.log('status:', cap.status, 'html bytes:', cap.html?.length ?? 0, 'json:', cap.json !== null)
const parse = readCapture(store, cap)
console.log('verdict:', JSON.stringify(parse.verdict).slice(0, 300))
console.log('diagnostics:', parse.diagnostics)
console.log('first product:', JSON.stringify(parse.products[0] ?? null).slice(0, 200))
