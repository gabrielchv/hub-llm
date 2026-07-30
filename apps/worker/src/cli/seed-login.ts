/**
 * pnpm seed:login <store>
 *
 * Opens the store's login page in its persistent profile, headful, and waits for you to
 * finish by hand — 2FA and CAPTCHA included. Nothing is automated about the login
 * itself: that is deliberate, both because it cannot be reliably automated and because
 * a human-paced first session is the least suspicious thing an account can do.
 *
 * Requires a display. On a headless box, run it over X forwarding or on the desktop.
 */
import { createInterface } from 'node:readline/promises'
import { getStore, allStores } from '@hub/stores'
import { createRuntime } from '../runtime.js'

async function main(): Promise<number> {
  const storeId = process.argv[2]

  if (!storeId) {
    console.error('usage: pnpm seed:login <store>')
    console.error(`stores: ${allStores().map((s) => s.id).join(', ')}`)
    return 2
  }

  const store = getStore(storeId)
  if (store === undefined) {
    console.error(`unknown store: ${storeId}`)
    return 2
  }

  if (store.session === 'never') {
    console.error(
      `${store.label} is deliberately scraped logged out — it carries the highest ` +
        `account-ban risk of the set. Refusing to seed a session for it.`,
    )
    return 2
  }

  if (!process.env['DISPLAY'] && process.platform === 'linux') {
    console.error('no DISPLAY set. Login seeding needs a visible browser window.')
    return 2
  }

  // Headful regardless of config: the whole point is that you can see and use it.
  const { browser } = createRuntime({ headless: false })
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  try {
    console.log(`opening ${store.label} (${store.loginUrl ?? store.homeUrl})`)
    console.log('log in by hand, then come back here and press Enter.')

    const authed = await browser.openForLogin(store, async () => {
      await rl.question('\npress Enter once you are logged in... ')
    })

    if (authed === true) {
      console.log(`\nsession seeded: ${store.loggedInMarker} found on ${store.homeUrl}`)
      console.log(`profile stored under the profiles directory as ${store.id}/`)
      return 0
    }
    if (authed === null) {
      console.log(
        `\nsession saved, but ${store.label} declares no logged-in marker so it could not ` +
          `be verified. Run: pnpm verify:stores ${store.id}`,
      )
      return 0
    }
    console.error(
      `\ncould not confirm the session: ${store.loggedInMarker} was not found on ${store.homeUrl}.\n` +
        `The profile was still saved — if you are sure you logged in, the marker may have ` +
        `changed and needs updating in the adapter.`,
    )
    return 1
  } finally {
    rl.close()
    await browser.close()
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
