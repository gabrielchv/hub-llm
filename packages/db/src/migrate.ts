/** pnpm db:migrate — create or update the SQLite schema in place. */
import { loadConfig } from '@hub/config'
import { openDb } from './index.js'

const config = loadConfig()
const db = openDb(config.databaseUrl)
const tables = db.$raw
  .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
  .all() as Array<{ name: string }>

console.log(`schema applied to ${config.databaseUrl}`)
console.log(`tables: ${tables.map((t) => t.name).join(', ')}`)
db.$raw.close()
