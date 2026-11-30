import { STORE_IDS, type StoreId } from '@hub/schema'
import type { StoreAdapter } from './types.js'
import { aliexpress } from './stores/aliexpress.js'
import { amazon } from './stores/amazon.js'
import { americanas } from './stores/americanas.js'
import { casasbahia } from './stores/casasbahia.js'
import { centauro } from './stores/centauro.js'
import { enjoei } from './stores/enjoei.js'
import { kabum } from './stores/kabum.js'
import { magalu } from './stores/magalu.js'
import { mercadolivre } from './stores/mercadolivre.js'
import { olx } from './stores/olx.js'
import { shopee } from './stores/shopee.js'

/**
 * Implemented store adapters.
 *
 * A store appears here only once its adapter has been verified against real markup
 * and has a committed fixture. An id in STORE_IDS with no entry here is reported as
 * `not_implemented` rather than silently returning nothing — the same fail-loud rule
 * that applies to a store whose parser breaks.
 */
export const REGISTRY: Record<string, StoreAdapter> = {
  [aliexpress.id]: aliexpress,
  [amazon.id]: amazon,
  [americanas.id]: americanas,
  [casasbahia.id]: casasbahia,
  [centauro.id]: centauro,
  [enjoei.id]: enjoei,
  [kabum.id]: kabum,
  [magalu.id]: magalu,
  [mercadolivre.id]: mercadolivre,
  [olx.id]: olx,
  [shopee.id]: shopee,
}

export function allStores(): StoreAdapter[] {
  return Object.values(REGISTRY)
}

export function getStore(id: string): StoreAdapter | undefined {
  return REGISTRY[id]
}

/** Ids declared in the schema that have no adapter yet. */
export function pendingStoreIds(): StoreId[] {
  return STORE_IDS.filter((id) => REGISTRY[id] === undefined)
}

/**
 * Resolve a requested store list to adapters, reporting unknown ids instead of
 * dropping them: a typo in a store name must not look like a store with no results.
 */
export function resolveStores(requested?: string[]): {
  stores: StoreAdapter[]
  unknown: string[]
} {
  if (requested === undefined || requested.length === 0) {
    return { stores: allStores(), unknown: [] }
  }
  const stores: StoreAdapter[] = []
  const unknown: string[] = []
  for (const id of requested) {
    const store = REGISTRY[id]
    if (store === undefined) unknown.push(id)
    else stores.push(store)
  }
  return { stores, unknown }
}
