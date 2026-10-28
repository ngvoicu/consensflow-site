#!/usr/bin/env node
/**
 * Checks the Supported versions page (status/index.html) in Chromium (Playwright
 * comes from a ConsensFlow checkout, as check-models.mjs has it):
 *
 *   node tools/check-status.mjs ../../consensflow [folder for screenshots]
 *
 * It reads the page's data block (#status-data) and checks its shape, its dates
 * and that no release is qualified by its stage; checks that each status the page
 * shows is the one the rule gives for the data (the rule is written out a second
 * time here, so a renderer that drifts from the page's text fails); that the page
 * loads nothing from another origin and logs nothing; that hostile data is put on
 * the page as text and nothing else; that an unreadable data block gives the one
 * sentence; that the home page and the sitemap link it; and that nothing scrolls
 * sideways at 390 px. With a folder, it also takes the page at 1280 and 390 px,
 * light and dark. It starts no harness and reads nothing from the machine. Exits 1
 * on the first failure.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { servePreview } from './models-preview.mjs'

const SITE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const checkout = resolve(process.argv[2] ?? '../../consensflow')
const shots = process.argv[3] && resolve(process.argv[3])
const { chromium } = createRequire(join(checkout, 'app', 'package.json'))('playwright')

const HTML = readFileSync(join(SITE, 'status', 'index.html'), 'utf8')
const BLOCK = /(<script type="application\/json" id="status-data">\n)([\s\S]*?)(\n<\/script>)/
const data = JSON.parse(HTML.match(BLOCK)[2])

const ORDER = ['claude-code', 'codex', 'pi', 'devin', 'muse-code']
const NAMES = ['Claude Code', 'Codex', 'Pi', 'Devin', 'Muse Code']
const PLATFORMS = ['mac', 'windows']
const LABELS = { mac: 'Mac', windows: 'Windows' }
const WORDS = {
  supported: 'Supported',
  newer: "Newer than we've tested: it may work, and we're testing it",
  unsupported: 'Not supported',
  unmeasured: 'Not yet measured',
}
const SENTENCE = "The list of supported versions can't be shown right now. The releases are at github.com/ngvoicu/consensflow/releases."
const ISO = /^\d{4}-\d{2}-\d{2}$/

const ok = (what) => console.log(`ok  ${what}`)

/** The rule, as the page's text gives it (not copied from the page's script). */
const numbers = (version) => String(version).replace(/-R/i, '.').split('.').map((part) => Number.parseInt(part, 10) || 0)
function newerThan(a, b) {
  const [x, y] = [numbers(a), numbers(b)]
  for (let at = 0; at < Math.max(x.length, y.length); at += 1) {
    const diff = (x[at] ?? 0) - (y[at] ?? 0)
    if (diff) return diff > 0
  }
  return false
}
function expected(harness, platform) {
  const tested = harness.tested?.[platform]
  if (!tested?.version) return 'unmeasured'
  if (harness.vendor?.verdict === 'broken') return 'unsupported'
  return harness.vendor?.version && newerThan(harness.vendor.version, tested.version) ? 'newer' : 'supported'
}

/** What the data says, before any browser: shape, order, dates, no stage in a name. */
function theData() {
  assert.deepEqual(data.harnesses.map((h) => h.id), ORDER, 'the five harnesses, in order')
  assert.deepEqual(data.harnesses.map((h) => h.name), NAMES, 'their names')
  assert.match(data.updated, ISO, 'updated is a date')
  for (const key of ['stable', 'alpha', 'next']) assert.match(data.app[key], /^\d+\.\d+\.\d+$/, `app.${key} is a version with no stage`)
  const dates = []
  for (const h of data.harnesses) {
    assert.equal(typeof h.oldest.enforced === 'boolean' || h.oldest.enforced === 'unreleased', true, `${h.id}: enforced says how`)
    assert.ok(h.oldest.version === null || typeof h.oldest.version === 'string', `${h.id}: oldest.version`)
    assert.ok(h.oldest.text, `${h.id}: oldest says what it is`)
    assert.ok(h.vendor.version, `${h.id}: the vendor's newest`)
    assert.ok(h.vendor.feed, `${h.id}: where it was read`)
    dates.push(h.vendor.date)
    for (const platform of PLATFORMS) {
      const tested = h.tested[platform]
      assert.ok(tested, `${h.id}/${platform}: tested says something`)
      if (tested.version) {
        assert.ok(tested.suites.length > 0, `${h.id}/${platform}: suites that passed`)
        assert.equal(new Set(tested.suites).size, tested.suites.length, `${h.id}/${platform}: no suite twice`)
        dates.push(tested.date, tested.earlier?.date)
        // The oldest accepted is never newer than the newest tested.
        if (h.oldest.version) assert.ok(!newerThan(h.oldest.version, tested.version), `${h.id}/${platform}: oldest is not above tested`)
      } else {
        assert.ok(tested.why, `${h.id}/${platform}: not yet measured says why`)
      }
    }
  }
  for (const date of dates.filter(Boolean)) {
    assert.match(date, ISO, `${date} is a date`)
    assert.ok(date <= data.updated, `${date} is not after the page's date`)
  }
  assert.ok(!/alpha\.\d|beta\.\d|rc\.\d|pre-?release/i.test(JSON.stringify(data)), 'no release is qualified by its stage in the data')
  ok('the data block: five harnesses in order, dates, no stage in a version')
}

/** The home page and the sitemap link the page, and OpenCode's wording on the home page is as it was. */
function theLinks() {
  const home = readFileSync(join(SITE, 'index.html'), 'utf8')
  assert.ok((home.match(/href="\.\/status\/"/g) ?? []).length >= 2, 'the home page links ./status/ where the harnesses are named')
  const sitemap = readFileSync(join(SITE, 'sitemap.xml'), 'utf8')
  assert.ok(sitemap.includes('<loc>https://consensflow.ngvoicu.dev/status/</loc>'), 'the sitemap lists /status/')
  assert.ok(sitemap.includes(`<lastmod>${data.updated}</lastmod>`), 'the sitemap dates it')
  ok('the home page and the sitemap link /status/')
}

async function withPage(check, { viewport = { width: 1280, height: 900 }, colorScheme = 'dark', route } = {}) {
  const server = await servePreview({})
  const context = await browser.newContext({ viewport, colorScheme })
  const page = await context.newPage()
  const problems = []
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) problems.push(`console ${m.type()}: ${m.text()}`) })
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`))
  page.on('requestfailed', (r) => problems.push(`request failed: ${r.url()}`))
  page.on('request', (r) => { if (!r.url().startsWith(server.url) && !r.url().startsWith('data:')) problems.push(`left the site: ${r.url()}`) })
  if (route) await page.route('**/status/', (r) => r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: route }))
  try {
    await page.goto(`${server.url}/status/`)
    await page.waitForSelector('.harness, #unavailable:not([hidden])')
    return await check(page, problems)
  } finally {
    await context.close()
    await server.close()
  }
}

/** What the page shows: [{ id, name, platforms: { Mac: statusWord, ... } }] in page order. */
const shown = (page) => page.evaluate(() => [...document.querySelectorAll('.harness')].map((section) => ({
  id: section.id,
  name: section.querySelector('h2').firstChild.textContent,
  platforms: Object.fromEntries([...section.querySelectorAll('.plat')].map((plat) => [plat.querySelector('h3').textContent, plat.querySelector('.status b').textContent])),
})))

async function theStatuses() {
  await withPage(async (page, problems) => {
    const rows = await shown(page)
    assert.deepEqual(rows.map((r) => r.id), ORDER, 'the page lists the harnesses in order')
    for (const [at, h] of data.harnesses.entries()) {
      assert.equal(rows[at].name, h.name)
      for (const platform of PLATFORMS) {
        assert.equal(rows[at].platforms[LABELS[platform]], WORDS[expected(h, platform)], `${h.name} on ${LABELS[platform]}`)
      }
    }
    assert.equal(await page.locator('#updated').innerText(), `Updated ${data.updated}`)
    assert.equal(await page.locator('.other h2').innerText(), data.opencode.name)
    assert.equal(await page.locator('.other p').innerText(), data.opencode.text)
    for (const h of data.harnesses) assert.ok(await page.locator(`#jump a[href="#${h.id}"]`).count(), `${h.name} has a link in the jump list`)
    assert.deepEqual(problems, [], 'nothing logged, nothing loaded from elsewhere')
    const text = await page.locator('body').innerText()
    assert.ok(!/alpha\.\d|pre-?release/i.test(text), 'no release is qualified by its stage on the page')
  })
  ok('each status is the one the rule gives; the page loads nothing else and logs nothing')
}

/** Every status of the rule, shown, on data made for it. */
async function theRuleOnMadeData() {
  const made = structuredClone(data)
  const [one] = made.harnesses
  one.vendor.version = '9.9.9'
  one.tested.windows.version = null
  one.tested.windows.why = 'made for the check'
  made.harnesses[1].vendor.verdict = 'broken'
  made.harnesses[2].vendor.version = '1.3.9'
  made.harnesses[4].vendor.version = '1.4.13-R6996.2'
  const html = HTML.replace(BLOCK, (_, a, _b, c) => a + JSON.stringify(made) + c)
  await withPage(async (page) => {
    const rows = await shown(page)
    assert.equal(rows[0].platforms.Mac, WORDS.newer)
    assert.equal(rows[0].platforms.Windows, WORDS.unmeasured)
    assert.equal(rows[1].platforms.Mac, WORDS.unsupported)
    assert.equal(rows[2].platforms.Mac, WORDS.supported, 'a vendor release older than the newest tested is supported')
    assert.equal(rows[4].platforms.Mac, WORDS.newer, "a Muse build number is ordered after the three numbers")
  }, { route: html })
  ok('the four statuses and the order of a Muse build number, on data made for them')
}

async function hostileData() {
  const bad = '<img src=x onerror="window.__pwned=1">'
  const made = structuredClone(data)
  made.updated = bad
  made.harnesses[0].name = bad
  made.harnesses[0].oldest.text = bad
  made.harnesses[0].vendor.feed = bad
  made.harnesses[0].tested.mac.suites = [bad]
  made.opencode.text = bad
  const html = HTML.replace(BLOCK, (_, a, _b, c) => a + JSON.stringify(made).replaceAll('</', '<\\/') + c)
  await withPage(async (page) => {
    assert.equal(await page.evaluate(() => window.__pwned), undefined, 'no script ran')
    assert.equal(await page.locator('main img').count(), 0, 'no element was made from the data')
    assert.ok((await page.locator('body').innerText()).includes(bad), 'the data is on the page as text')
  }, { route: html })
  ok('hostile data is put on the page as text, and nothing else')
}

async function unreadableData() {
  const html = HTML.replace(BLOCK, (_, a, _b, c) => `${a}{ not json${c}`)
  await withPage(async (page) => {
    assert.equal(await page.locator('#unavailable').innerText(), SENTENCE)
    assert.equal(await page.locator('.harness').count(), 0)
  }, { route: html })
  ok('an unreadable data block gives the one sentence')
}

async function narrowAndShots() {
  for (const [width, height] of [[1280, 900], [390, 844]]) {
    for (const colorScheme of ['light', 'dark']) {
      await withPage(async (page) => {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
        assert.equal(wide, false, `nothing scrolls sideways at ${width} px (${colorScheme})`)
        if (shots) {
          mkdirSync(shots, { recursive: true })
          await page.screenshot({ path: join(shots, `status-${width}-${colorScheme}.png`) })
          await page.screenshot({ path: join(shots, `status-${width}-${colorScheme}-full.png`), fullPage: true })
        }
      }, { viewport: { width, height }, colorScheme })
    }
  }
  ok(shots ? `1280 and 390 px, light and dark: no sideways scroll; screenshots in ${shots}` : '1280 and 390 px, light and dark: no sideways scroll')
}

const browser = await chromium.launch()
const failures = []
try {
  theData()
  theLinks()
  await theStatuses()
  await theRuleOnMadeData()
  await hostileData()
  await unreadableData()
  await narrowAndShots()
} catch (error) {
  failures.push(error)
} finally {
  await browser.close()
}
if (failures.length) {
  console.error(failures[0])
  process.exit(1)
}
