import { z } from 'zod'

/** The 12 marketplaces of v1. Adding a store starts by adding its id here. */
export const STORE_IDS = [
  'mercadolivre',
  'amazon',
  'magalu',
  'americanas',
  'casasbahia',
  'shopee',
  'aliexpress',
  'netshoes',
  'centauro',
  'kabum',
  'enjoei',
  'olx',
] as const

export const storeIdSchema = z.enum(STORE_IDS)
export type StoreId = z.infer<typeof storeIdSchema>

export const conditionSchema = z.enum(['new', 'used', 'refurbished', 'unknown'])
export type Condition = z.infer<typeof conditionSchema>

/** Which read strategy produced a record. Provenance, kept on every product. */
export const readStrategySchema = z.enum(['apiReplay', 'embeddedJson', 'selectors', 'jsonLd'])
export type ReadStrategy = z.infer<typeof readStrategySchema>

export const transportSchema = z.enum(['http', 'browser'])
export type Transport = z.infer<typeof transportSchema>

/**
 * A single listing at a single store. priceBrl is always the result of parseBrl;
 * shippingBrl null means unknown, never free — free shipping is freeShipping: true
 * with shippingBrl 0.
 */
export const productSchema = z.object({
  storeId: storeIdSchema,
  title: z.string().min(1),
  priceBrl: z.number().positive(),
  originalPriceBrl: z.number().positive().nullable().default(null),
  shippingBrl: z.number().min(0).nullable().default(null),
  freeShipping: z.boolean().nullable().default(null),
  url: z.string().url(),
  canonicalUrl: z.string().min(1),
  image: z.string().nullable().default(null),
  seller: z.string().nullable().default(null),
  rating: z.number().min(0).max(5).nullable().default(null),
  reviewsCount: z.number().int().min(0).nullable().default(null),
  inStock: z.boolean().nullable().default(null),
  condition: conditionSchema.default('unknown'),
  modelCode: z.string().nullable().default(null),
  sourceStrategy: readStrategySchema,
  capturedAt: z.string().datetime(),
})
export type Product = z.infer<typeof productSchema>

/** Typed reasons a store is not returning usable data. Each maps to one user action. */
export const brokenReasonSchema = z.enum([
  'no_session',
  'session_expired',
  'challenge',
  'blocked',
  'layout_changed',
  /** Results came back, but they are not answers to the query that was asked. */
  'irrelevant_results',
  'timeout',
  'http_error',
  'parse_error',
  'not_implemented',
])
export type BrokenReason = z.infer<typeof brokenReasonSchema>

export const verdictStatusSchema = z.enum(['ok', 'degraded', 'broken'])
export type VerdictStatus = z.infer<typeof verdictStatusSchema>

export const verdictSchema = z.object({
  status: verdictStatusSchema,
  reason: brokenReasonSchema.nullable().default(null),
  detail: z.string().nullable().default(null),
  resultCount: z.number().int().min(0),
  /** Fraction of records missing each required field, 0..1. */
  nullRates: z.record(z.string(), z.number().min(0).max(1)).default({}),
})
export type Verdict = z.infer<typeof verdictSchema>

/**
 * Everything a read strategy is allowed to see. No browser, no network, no clock —
 * a capture is replayable, which is what makes fixture tests exact.
 */
export const rawCaptureSchema = z.object({
  storeId: storeIdSchema,
  /**
   * The search term this capture was taken for. Needed to tell "the store answered
   * my question" from "the store answered some other question" — a wrong search URL
   * that silently redirects to a homepage returns a full, plausible product list.
   */
  query: z.string().default(''),
  url: z.string(),
  finalUrl: z.string().default(''),
  status: z.number().int().nullable().default(null),
  transport: transportSchema,
  html: z.string().nullable().default(null),
  json: z.unknown().nullable().default(null),
  capturedAt: z.string().datetime(),
})
export type RawCapture = z.infer<typeof rawCaptureSchema>

export interface ParseResult {
  products: Product[]
  verdict: Verdict
  diagnostics: string[]
}

export const searchSpecSchema = z.object({
  query: z.string().min(1),
  stores: z.array(storeIdSchema).optional(),
  pages: z.number().int().min(1).max(5).default(1),
  minPriceBrl: z.number().positive().optional(),
  maxPriceBrl: z.number().positive().optional(),
  condition: conditionSchema.optional(),
  /** Postal code used for shipping quotes and total landed cost. */
  cep: z.string().regex(/^\d{5}-?\d{3}$/).optional(),
})
export type SearchSpec = z.infer<typeof searchSpecSchema>

export const jobTypeSchema = z.enum([
  'search.store',
  'verify.store',
  'product.detail',
  'watch.run',
  'medic.diagnose',
  'interactive.session',
])
export type JobType = z.infer<typeof jobTypeSchema>

export const jobStatusSchema = z.enum(['queued', 'running', 'done', 'failed'])
export type JobStatus = z.infer<typeof jobStatusSchema>

export const searchStoreJobSchema = z.object({
  type: z.literal('search.store'),
  searchId: z.number().int(),
  storeId: storeIdSchema,
  query: z.string().min(1),
  page: z.number().int().min(1).default(1),
})

export const verifyStoreJobSchema = z.object({
  type: z.literal('verify.store'),
  storeId: storeIdSchema,
  query: z.string().min(1),
})

export const medicDiagnoseJobSchema = z.object({
  type: z.literal('medic.diagnose'),
  storeId: storeIdSchema,
  capturePath: z.string(),
  reason: brokenReasonSchema,
})

export const watchRunJobSchema = z.object({
  type: z.literal('watch.run'),
  watchId: z.number().int(),
})

/** Open a browser window for the user to drive: log in, or clear a CAPTCHA. */
export const interactiveSessionJobSchema = z.object({
  type: z.literal('interactive.session'),
  sessionId: z.number().int(),
  storeId: storeIdSchema,
  mode: z.enum(['login', 'unblock']),
})

export const jobPayloadSchema = z.discriminatedUnion('type', [
  searchStoreJobSchema,
  verifyStoreJobSchema,
  medicDiagnoseJobSchema,
  watchRunJobSchema,
  interactiveSessionJobSchema,
])
export type JobPayload = z.infer<typeof jobPayloadSchema>

/** Heat governs the minimum gap between requests to a store. Escalates only on evidence. */
export const heatSchema = z.enum(['cool', 'warm', 'hot'])
export type Heat = z.infer<typeof heatSchema>

export const HEAT_GAP_MS: Record<Heat, [number, number]> = {
  cool: [500, 1_500],
  warm: [3_000, 8_000],
  hot: [20_000, 60_000],
}

export const alertTypeSchema = z.enum([
  'price_drop',
  'restock',
  'store_broken',
  'store_recovered',
  'medic_patch_ready',
])
export type AlertType = z.infer<typeof alertTypeSchema>
