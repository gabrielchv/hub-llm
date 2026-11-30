import { describe, expect, it } from 'vitest'
import { isChallengeCookie } from '../src/browser.js'

/**
 * The quarantine is only safe because this predicate is narrow. A false positive logs
 * the user out of a marketplace and costs a headful login to restore; a false negative
 * leaves the store blocked. Both directions are tested against real cookie names.
 */
describe('isChallengeCookie', () => {
  it('matches the WAF cookies observed in this stack profiles', () => {
    // Read out of profiles/olx/cookies.json while OLX was stuck at 403.
    for (const name of ['cf_clearance', '__cf_bm', '_cfuvid']) {
      expect(isChallengeCookie(name), name).toBe(true)
    }
  })

  it('matches the other bot-management vendors', () => {
    for (const name of [
      '_abck',
      'bm_sz',
      'bm_sv',
      'ak_bmsc',
      'datadome',
      '_px3',
      '_pxvid',
      'incap_ses_123_456',
      'visid_incap_12345',
      'nlbi_12345',
      'reese84',
      'KP_UIDz-ssn',
    ]) {
      expect(isChallengeCookie(name), name).toBe(true)
    }
  })

  it('leaves session and preference cookies alone', () => {
    // Every one of these is live in profiles/mercadolivre/cookies.json. Clearing any of
    // them would sign the user out of a store they logged into by hand.
    for (const name of [
      '_d2id',
      'c_Z1I9OLA',
      'cp',
      'inferredZipcode',
      '_csrf',
      'main_domain',
      'main_attributes',
      'categories',
      'backend_dejavu_info',
      'last_query',
      'g_state',
      'session-id',
      'x-main',
      'at-acbbr',
      'sess-at-acbbr',
    ]) {
      expect(isChallengeCookie(name), name).toBe(false)
    }
  })

  it('does not match on a substring', () => {
    // "datadome_preference" is not DataDome's clearance cookie, and a loose rule here
    // is how a quarantine quietly turns into a profile wipe.
    expect(isChallengeCookie('my_cf_clearance')).toBe(false)
    expect(isChallengeCookie('datadome_optout')).toBe(false)
  })
})
