import { HEAT_GAP_MS, type Heat, type StoreId } from '@hub/schema'

/**
 * Pacing that costs nothing when nothing is owed.
 *
 * The gap is measured against the last time this store was actually hit, so a store
 * untouched for five minutes waits zero. The old implementation slept a fixed
 * interval after every page whether or not any time had passed, which is where most
 * of its wall-clock went.
 */

export interface PacingState {
  lastHitAt: number
  heat: Heat
  cleanRuns: number
  hotUntil: number
}

const CLEAN_RUNS_TO_COOL = 20
const HOT_COOLDOWN_MS = 60 * 60 * 1000

export class Pacer {
  private state = new Map<StoreId, PacingState>()

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep,
    private readonly jitter: () => number = Math.random,
  ) {}

  /** Seed heat from persisted store_health so restarts do not forget a hot store. */
  prime(storeId: StoreId, heat: Heat, lastHitAt = 0): void {
    this.state.set(storeId, { lastHitAt, heat, cleanRuns: 0, hotUntil: 0 })
  }

  heatOf(storeId: StoreId): Heat {
    return this.state.get(storeId)?.heat ?? 'cool'
  }

  /** Milliseconds the next request to this store must wait. Zero is the common case. */
  owedDelay(storeId: StoreId, initialHeat: Heat = 'cool'): number {
    const s = this.ensure(storeId, initialHeat)
    const t = this.now()

    if (s.heat === 'hot' && s.hotUntil > 0 && t > s.hotUntil) {
      s.heat = 'warm'
      s.hotUntil = 0
    }

    const [min, max] = HEAT_GAP_MS[s.heat]
    const gap = min + this.jitter() * (max - min)
    const elapsed = t - s.lastHitAt
    return Math.max(0, Math.round(gap - elapsed))
  }

  async wait(storeId: StoreId, initialHeat: Heat = 'cool'): Promise<number> {
    const delay = this.owedDelay(storeId, initialHeat)
    if (delay > 0) await this.sleep(delay)
    const s = this.ensure(storeId, initialHeat)
    s.lastHitAt = this.now()
    return delay
  }

  /** A request that came back clean. Enough of these cool a warm store down. */
  recordClean(storeId: StoreId): Heat {
    const s = this.ensure(storeId, 'cool')
    s.cleanRuns += 1
    if (s.heat === 'warm' && s.cleanRuns >= CLEAN_RUNS_TO_COOL) {
      s.heat = 'cool'
      s.cleanRuns = 0
    }
    return s.heat
  }

  /**
   * The store pushed back. One soft signal warms it; a signal while already warm,
   * or any hard block, makes it hot.
   */
  recordPushback(storeId: StoreId, severity: 'soft' | 'hard'): Heat {
    const s = this.ensure(storeId, 'cool')
    s.cleanRuns = 0
    if (severity === 'hard' || s.heat === 'warm' || s.heat === 'hot') {
      s.heat = 'hot'
      s.hotUntil = this.now() + HOT_COOLDOWN_MS
    } else {
      s.heat = 'warm'
    }
    return s.heat
  }

  private ensure(storeId: StoreId, initialHeat: Heat): PacingState {
    let s = this.state.get(storeId)
    if (s === undefined) {
      s = { lastHitAt: 0, heat: initialHeat, cleanRuns: 0, hotUntil: 0 }
      this.state.set(storeId, s)
    }
    return s
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
