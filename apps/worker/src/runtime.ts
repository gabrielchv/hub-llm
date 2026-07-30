import { loadConfig } from '@hub/config'
import { BrowserPool, Pacer } from '@hub/scrape'

/**
 * Shared runtime wiring for the worker process and its CLIs, so a one-off command
 * and the long-running queue behave identically — same pacing, same profiles, same
 * transport rules.
 */
export function createRuntime(overrides: { headless?: boolean } = {}) {
  const config = loadConfig()
  const browser = new BrowserPool({
    profilesDir: config.profilesDir,
    headless: overrides.headless ?? config.headless,
    keepAliveMs: config.browserKeepAliveMs,
    navTimeoutMs: config.navTimeoutMs,
    chromePath: config.chromePath,
  })
  const pacer = new Pacer()
  return { config, browser, pacer }
}
