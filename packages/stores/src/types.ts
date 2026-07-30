import type {
  Condition,
  Heat,
  Product,
  RawCapture,
  ReadStrategy,
  SearchSpec,
  StoreId,
  Transport,
} from '@hub/schema'

/** A record as a reader produced it: fields still raw, nothing normalised yet. */
export interface RawRecord {
  title?: string | null
  price?: unknown
  originalPrice?: unknown
  shipping?: unknown
  freeShipping?: boolean | null
  url?: string | null
  image?: string | null
  seller?: string | null
  rating?: unknown
  reviewsCount?: unknown
  inStock?: boolean | null
  condition?: Condition | null
}

export interface ReadContext {
  capture: RawCapture
  store: StoreAdapter
}

export interface ReaderOutput {
  records: RawRecord[]
  strategy: ReadStrategy
  diagnostics: string[]
  /**
   * Did the reader find the place products live — the JSON path, the results container?
   *
   * This is what separates "the store has nothing for this query" from "the parser broke".
   * KaBuM! answers a search for trainers with its declared path present and an empty array;
   * calling that a layout change would turn an electronics shop not stocking shoes into a
   * red store, and would send the repair agent after a parser that is working.
   */
  located: boolean
}

/** Pure: a capture in, raw records out. No I/O, no clock, no randomness. */
export interface Reader {
  strategy: ReadStrategy
  /** Human-readable summary used in diagnostics and conformance output. */
  describe: string
  run(ctx: ReadContext): ReaderOutput
}

/** A request the transport layer issues instead of loading a search page. */
export interface ApiRequest {
  url: string
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  /** When true the request must be issued from inside the browser page context
   *  so the store's own cookies and WAF checks pass. */
  fromPage?: boolean
}

export interface StoreExpectation {
  /** Below this many usable products, the store is broken, not empty. */
  minResults: number
  /** Fields that must be present on a usable product. */
  required: Array<keyof Product>
  /** Fraction of records allowed to miss a required field before degraded. Default 0.2. */
  maxNullRate?: number
  /**
   * Minimum fraction of results whose title matches a query token. Default 0.3.
   * Set to 0 for stores whose catalogue legitimately answers with unrelated items
   * (a query with no matches in that catalogue is a real, empty answer).
   */
  minQueryRelevance?: number
}

export interface StoreAdapter {
  id: StoreId
  label: string
  /** required: refuses to run unseeded. never: deliberately scraped logged out. */
  session: 'required' | 'optional' | 'never'
  /** Preference order. The first entry is tried, later entries are escalations. */
  transport: Transport[]
  /** Heat this store starts at before any evidence. */
  initialHeat: Heat
  homeUrl: string
  loginUrl?: string
  /** Element present only when authenticated. Required when session is 'required'. */
  loggedInMarker?: string
  /** Build the human-facing search URL. */
  search(spec: SearchPageSpec): string
  /** Build the store's own search API request, when it has one. */
  api?(spec: SearchPageSpec): ApiRequest
  /** Wait condition for the browser transport. */
  ready?: string
  /** Infinite-scroll stores need scripted scrolling before capture. */
  scroll?: boolean
  /**
   * Titles that are not results. Applied centrally to every reader's output, so a
   * fallback reader cannot let through what the primary filters out.
   *
   * Sponsored placements are the case that matters: Amazon prefixes them
   * "Anúncio patrocinado – " and they are frequently accessories rather than the product
   * searched for, so ranking them as offers makes the cheapest result a phone case.
   */
  rejectTitle?: RegExp
  /**
   * Text the store shows when a search genuinely has no matches. A second, independent
   * signal alongside the reader's own `located`, for stores whose markup gives no other
   * evidence.
   */
  emptyMarker?: RegExp
  /** One reader, or a primary plus explicit fallbacks. Never an implicit ladder. */
  read: Reader[]
  expect: StoreExpectation
  notes?: string
}

export interface SearchPageSpec {
  query: string
  page: number
  spec?: SearchSpec
}

export type { Product, RawCapture, SearchSpec, StoreId }
