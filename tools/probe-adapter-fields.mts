/**
 * Adapter authoring against the transport that actually works.
 *
 * Every earlier discovery run used the driver launcher and was denied by four of these
 * five stores, so their markup was never seen. This spawns Chrome as a plain subprocess
 * and attaches over CDP — the same path BrowserPool now uses — then reports, per store:
 * embedded product JSON if any, the repeating card container, and a field-by-field guess
 * with the value each selector actually produced.
 *
 * Run: pnpm exec tsx tools/probe-adapter-fields.mts [storeId ...]
 */
import { spawn } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = '/tmp/claude-1000/-home-gazerah-Documents-hub-llm/2aa14d89-10ac-43bc-b886-dfd003cf266a/scratchpad'
const QUERY = 'tenis vans'
const slug = QUERY.replace(/\s+/g, '-')

const TARGETS: Array<{ id: string; url: string; scroll: number }> = [
  { id: 'magalu', url: `https://www.magazineluiza.com.br/busca/${QUERY.replace(/\s+/g, '+')}/`, scroll: 2 },
  { id: 'netshoes', url: `https://www.netshoes.com.br/busca?q=${QUERY.replace(/\s+/g, '+')}`, scroll: 2 },
  { id: 'casasbahia', url: `https://www.casasbahia.com.br/${slug}/b`, scroll: 2 },
  { id: 'aliexpress', url: `https://pt.aliexpress.com/w/wholesale-${slug}.html`, scroll: 3 },
  { id: 'shopee', url: `https://shopee.com.br/search?keyword=${encodeURIComponent(QUERY)}`, scroll: 4 },
]

const chromePath = process.env['CHROME_PATH']
if (chromePath === undefined) throw new Error('CHROME_PATH must be set')

const mod: any = await import('patchright')
const chromium = mod.chromium

async function freePort(): Promise<number> {
  const { createServer } = await import('node:net')
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      const p = typeof a === 'object' && a !== null ? a.port : 0
      s.close(() => (p === 0 ? reject(new Error('no port')) : resolve(p)))
    })
  })
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('-'))
const targets = wanted.length > 0 ? TARGETS.filter((t) => wanted.includes(t.id)) : TARGETS

for (const target of targets) {
  const profile = await mkdtemp(join(tmpdir(), `fields-${target.id}-`))
  const port = await freePort()
  const child = spawn(
    chromePath,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1366,900',
      '--lang=pt-BR',
      '--mute-audio',
      'about:blank',
    ],
    { stdio: 'ignore', env: { ...process.env, TZ: 'America/Sao_Paulo' } },
  )

  let browser: any = null
  for (let i = 0; i < 60; i += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
      break
    } catch {
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  if (browser === null) {
    child.kill('SIGKILL')
    console.log(`\n### ${target.id}: chrome never came up`)
    continue
  }

  try {
    const page = await browser.contexts()[0].newPage()
    const res = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForTimeout(7_000)
    for (let i = 0; i < target.scroll; i += 1) {
      await page.mouse.wheel(0, 2000)
      await page.waitForTimeout(1_500)
    }
    await page.mouse.wheel(0, -8000)
    await page.waitForTimeout(1_000)

    const html = await page.content()
    await writeFile(join(OUT, `f-${target.id}.html`), html, 'utf8')
    const prices = (html.match(/R\$/g) ?? []).length
    console.log(`\n### ${target.id}  ${res?.status() ?? 0}  ${html.length} bytes  R$×${prices}`)
    console.log(`  url: ${page.url()}`)
    if (prices < 10) {
      console.log('  no prices — skipping field discovery')
      continue
    }

    // Embedded JSON beats selectors wherever it exists, so look there first.
    const embedded: string[] = await page.evaluate(() => {
      const out: string[] = []
      for (const s of Array.from(document.querySelectorAll('script'))) {
        const t = s.textContent ?? ''
        if (t.length < 5000) continue
        const id = s.id || s.getAttribute('type') || 'inline'
        if (/"(price|sellingPrice|bestPrice|preco)"/i.test(t)) out.push(`${id} (${t.length})`)
      }
      return out
    })
    console.log(`  product-ish scripts: ${embedded.join(', ') || 'none'}`)

    // Passed as source text, not as a function: tsx compiles this file with esbuild's
    // keepNames on, which rewrites inner functions to reference a `__name` helper that
    // does not exist inside the page. A string body never goes through that transform.
    const found = await page.evaluate(`(() => {
      const counts = new Map();
      for (const el of Array.from(document.querySelectorAll('li, article, div, a'))) {
        const text = el.textContent || '';
        if (!/R\\$\\s*\\d/.test(text) || text.length > 700 || text.length < 25) continue;
        if (el.querySelector('a[href]') === null && el.tagName !== 'A') continue;
        const testId = el.getAttribute('data-testid');
        const cls = (el.getAttribute('class') || '').split(/\\s+/).filter(Boolean).slice(0, 2);
        const key = testId !== null
          ? el.tagName.toLowerCase() + '[data-testid="' + testId + '"]'
          : cls.length > 0 ? el.tagName.toLowerCase() + '.' + cls.join('.') : el.tagName.toLowerCase();
        const prev = counts.get(key);
        if (prev === undefined) counts.set(key, { n: 1, el: el }); else prev.n += 1;
      }
      const ranked = [...counts.entries()].filter((e) => e[1].n >= 5).sort((a, b) => b[1].n - a[1].n);
      const top = ranked[0];
      if (top === undefined) return null;
      const card = top[1].el;
      const probe = (sel, attr) => {
        const el = sel === ':self' ? card : card.querySelector(sel);
        if (el === null) return '';
        const v = attr !== undefined ? (el.getAttribute(attr) || '') : (el.textContent || '');
        return v.trim().replace(/\\s+/g, ' ').slice(0, 90);
      };
      return {
        selector: top[0],
        count: top[1].n,
        alternatives: ranked.slice(1, 5).map((e) => e[0] + ' (' + e[1].n + ')'),
        fields: {
          'a[href] @href': probe('a[href]', 'href') || probe(':self', 'href'),
          'img @src': probe('img', 'src'),
          'img @alt': probe('img', 'alt'),
          'h2': probe('h2'),
          'h3': probe('h3'),
          '[data-testid*="title"]': probe('[data-testid*="title"]'),
          '[class*="title"]': probe('[class*="title"]'),
          '[data-testid*="price"]': probe('[data-testid*="price"]'),
          '[class*="price"]': probe('[class*="price"]'),
          'card text': (card.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 160)
        },
        outer: card.outerHTML.slice(0, 6000)
      };
    })()`) as any

    // Where a store ships __NEXT_DATA__, the adapter should read that instead: no hashed
    // class names to rot, and every field already typed.
    const nextPaths = await page.evaluate(`(() => {
      const el = document.getElementById('__NEXT_DATA__');
      if (el === null) return null;
      let root;
      try { root = JSON.parse(el.textContent || ''); } catch (e) { return null; }
      const out = [];
      const walk = (node, path, depth) => {
        if (depth > 12 || node === null || typeof node !== 'object' || out.length > 20) return;
        if (Array.isArray(node)) {
          const objs = node.filter((x) => x !== null && typeof x === 'object' && !Array.isArray(x));
          if (objs.length >= 3) {
            const keys = Object.keys(objs[0]);
            const hasName = keys.some((k) => /^(name|title|nome)$/i.test(k));
            const hasPrice = keys.some((k) => /price|preco/i.test(k));
            if (hasName && hasPrice) out.push({ path: path, count: objs.length, keys: keys.slice(0, 28), sample: JSON.stringify(objs[0]).slice(0, 700) });
          }
          node.slice(0, 3).forEach((v, i) => walk(v, path + '[' + i + ']', depth + 1));
          return;
        }
        for (const k of Object.keys(node)) walk(node[k], path === '' ? k : path + '.' + k, depth + 1);
      };
      walk(root, '', 0);
      return out;
    })()`) as any

    if (nextPaths !== null && nextPaths.length > 0) {
      console.log('  __NEXT_DATA__ product arrays:')
      for (const p of nextPaths.slice(0, 4)) {
        console.log(`    ${p.path}  (${p.count} items)`)
        console.log(`      keys: ${p.keys.join(', ')}`)
        console.log(`      sample: ${p.sample}`)
      }
    }

    if (found === null) {
      console.log('  no repeating card found')
      continue
    }
    console.log(`  card: ${found.selector}  (${found.count})`)
    console.log(`  alternatives: ${found.alternatives.join(', ') || 'none'}`)
    for (const [k, v] of Object.entries(found.fields)) {
      if (v !== '') console.log(`    ${k.padEnd(26)} ${v}`)
    }
    await writeFile(join(OUT, `f-${target.id}-card.html`), found.outer, 'utf8')
  } catch (err) {
    console.log(`  FAILED: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
  } finally {
    await browser.close().catch(() => undefined)
    child.kill()
  }
}
