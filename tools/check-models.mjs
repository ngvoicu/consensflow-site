#!/usr/bin/env node
/**
 * Checks the Supported models page (models/index.html) in Chromium, against a
 * ConsensFlow checkout (for the app's own presets and the tier the app gives
 * each, and for Playwright, as capture-screenshots.mjs has it):
 *
 *   node tools/check-models.mjs ../../consensflow [folder for screenshots]
 *
 * It serves the site with unsigned samples (tools/models-sample.mjs) and checks
 * that the page lists the harnesses, tiers and efforts in order, gives every
 * agent the tier the app gives it, lists no OpenCode agent, switches channel,
 * puts a hostile catalog on the page as text and nothing else, and says its one
 * sentence for a missing or unreadable file. With a folder, it also takes the
 * page at 1280 and 390 px, light and dark. Exits 1 on the first failure.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sampleCatalogs, writeSamples } from './models-sample.mjs'
import { servePreview } from './models-preview.mjs'

const checkout = resolve(process.argv[2] ?? '../../consensflow')
const shots = process.argv[3] && resolve(process.argv[3])
const { chromium } = createRequire(join(checkout, 'app', 'package.json'))('playwright')
const goldens = JSON.parse(readFileSync(join(checkout, 'crates/cf-catalog/tests/goldens/catalog.json'), 'utf8'))

const SENTENCE = "The list of supported models can't be loaded right now; the same agents are in the app, under Settings → Agents."
const HARNESS_LABELS = { claude: 'Claude Code', codex: 'Codex', pi: 'Pi', devin: 'Devin' }
const EFFORTS = ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off']

const temps = []
const folder = () => { const dir = mkdtempSync(join(tmpdir(), 'models-check-')); temps.push(dir); return dir }
const put = (dir, channel, body) => writeFileSync(join(dir, `${channel}.json`), typeof body === 'string' ? body : JSON.stringify(body))
const ok = (what) => console.log(`ok  ${what}`)

/** Opens the page on a server serving `catalogDir`'s files, runs `check(page, url)`, closes. */
async function withPage(catalogDir, check, { path = '/models/', viewport = { width: 1280, height: 900 }, colorScheme = 'dark', ready = '.harness, #unavailable:not([hidden])' } = {}) {
  const server = await servePreview({ catalogDir })
  const context = await browser.newContext({ viewport, colorScheme })
  const page = await context.newPage()
  const warnings = []
  page.on('console', (m) => { if (m.text().startsWith('Supported models:')) warnings.push(m.text()) })
  try {
    await page.goto(server.url + path)
    await page.waitForSelector(ready)
    return await check(page, warnings)
  } finally {
    await context.close()
    await server.close()
  }
}

/** The agents the app lists, OpenCode's left out, each with its harness and tier. */
const appAgents = () => Object.entries(goldens.catalog).filter(([h]) => h !== 'opencode').flatMap(([h, es]) => es.map((e) => ({ ...e, harness: h })))

/** Every one of the app's agents is on the page, once, with its tier, model and effort, and OpenCode is not. */
async function everyAgentAtItsTier(page, rows) {
  const app = appAgents()
  assert.equal(rows.length, app.length)
  for (const e of app) {
    const row = rows.find((r) => r.name.toLowerCase() === e.name)
    assert.ok(row, `${e.name} is listed`)
    assert.equal(row.harness, HARNESS_LABELS[e.harness], `${e.name}'s harness`)
    assert.equal(row.tier, goldens.workTiers[e.profile.workTier].label, `${e.name}'s tier`)
    assert.equal(row.model, e.model, `${e.name}'s model`)
    assert.equal(row.effort, e.effort ?? 'none', `${e.name}'s effort`)
  }
  assert.ok(!/opencode/i.test(await page.locator('body').innerText()), 'OpenCode is nowhere on the page')
}

/** What the page lists: [{ harness, tier, name, model, effort }] in page order. */
const listed = (page) => page.evaluate(() => [...document.querySelectorAll('.harness')].flatMap((h) =>
  [...h.querySelectorAll('.tier')].flatMap((t) => [...t.querySelectorAll('.agent')].map((a) => ({
    harness: h.querySelector('h2').firstChild.textContent,
    tier: t.querySelector('h3').firstChild.textContent,
    name: a.querySelector('.a-name').textContent,
    label: a.querySelector('.a-model > span:not(.image)')?.textContent ?? '',
    model: a.querySelector('.a-model code').textContent,
    effort: a.querySelector('.a-effort').textContent,
  })))))
const metaOf = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#meta > div')].map((d) => [d.querySelector('dt').textContent, d.querySelector('dd').textContent])))

async function main() {
  const samples = folder()
  writeSamples(checkout, samples)

  await withPage(samples, async (page) => {
    // The page reads the file and says what it says of itself.
    assert.equal(await page.locator('h1').count(), 1)
    assert.deepEqual(await metaOf(page), {
      Channel: 'stable', Revision: '12', Published: '25 October 2026', 'Needs ConsensFlow': '3.0.6-alpha.3 or later', Agents: '87',
    })
    ok('channel, revision, publication date, minimum app version and agent count')

    // Every agent, once, under the tier the app gives it; OpenCode's none.
    const rows = await listed(page)
    await everyAgentAtItsTier(page, rows)
    ok(`${rows.length} agents, each under the tier the app gives it, none of OpenCode's`)

    // The order: harnesses, tiers, efforts from the highest down.
    const order = (list, key) => [...new Set(list.map((r) => r[key]))]
    assert.deepEqual(order(rows, 'harness'), ['Claude Code', 'Codex', 'Pi', 'Devin'])
    for (const harness of order(rows, 'harness')) {
      const mine = rows.filter((r) => r.harness === harness)
      const tiers = order(mine, 'tier').map((label) => Object.keys(goldens.workTiers).findIndex((id) => goldens.workTiers[id].label === label))
      assert.deepEqual(tiers, [...tiers].sort((a, b) => a - b), `${harness}'s tiers go critical down to light`)
      for (const tier of order(mine, 'tier')) {
        const efforts = mine.filter((r) => r.tier === tier).map((r) => (r.effort === 'none' ? EFFORTS.length + 1 : EFFORTS.indexOf(r.effort)))
        assert.deepEqual(efforts, [...efforts].sort((a, b) => a - b), `${harness}, ${tier}: efforts go max down to low`)
      }
    }
    ok('harnesses, tiers and efforts in order')

    // A model carries the label the app gives it, wherever the catalog has that label to give.
    const labels = new Set(Object.values(sampleCatalogs(checkout).stable.modelLabels))
    for (const r of rows) {
      const e = appAgents().find((a) => a.name === r.name.toLowerCase())
      assert.equal(r.label, labels.has(e.profile.modelLabel) ? e.profile.modelLabel : '', `${r.name}'s model label`)
    }
    ok(`${rows.filter((r) => r.label).length} of ${rows.length} models carry a label, each the app's, and the rest have none to carry`)
  })

  // A tier rule that names its harness as `kind` does is read the same.
  const spelled = folder()
  writeSamples(checkout, spelled, 'kind')
  await withPage(spelled, async (page) => {
    await everyAgentAtItsTier(page, await listed(page))
    ok('tier rules naming their harness as `kind` give the same tiers')
  })

  // An image designer is light work, whatever a rule for its model says.
  const designer = sampleCatalogs(checkout).stable
  designer.tierRules.push({ harness: 'codex', model: 'codex-image', defaultTier: 'critical', efforts: {} })
  const designerDir = folder()
  put(designerDir, 'stable', designer)
  await withPage(designerDir, async (page) => {
    const row = (await listed(page)).find((r) => r.name === 'Pygmalion')
    assert.equal(row.tier, 'Light work')
    ok('an image designer is light work')
  })

  // The home page's The agents links to it.
  await withPage(samples, async (page) => {
    await page.click('#does a[href="./models/"]')
    await page.waitForURL('**/models/')
    await page.waitForSelector('.harness')
    ok('the home page links to it from The agents')
  }, { path: '/', ready: '#does' })

  // The channel switch, and a link to a channel.
  await withPage(samples, async (page) => {
    const pressed = () => page.evaluate(() => [...document.querySelectorAll('#channels button')].map((b) => b.getAttribute('aria-pressed')))
    assert.deepEqual(await pressed(), ['true', 'false'])
    await page.click('[data-channel="alpha"]')
    await page.waitForFunction(() => document.querySelector('#meta dd')?.textContent === 'alpha')
    assert.deepEqual(await metaOf(page), {
      Channel: 'alpha', Revision: '15', Published: '25 October 2026', 'Needs ConsensFlow': '3.0.6-alpha.3 or later', Agents: '88',
    })
    assert.ok((await listed(page)).some((r) => r.name === 'Sample alpha' && r.tier === 'Complex work' && r.harness === 'Codex'))
    assert.equal(new URL(page.url()).search, '?channel=alpha')
    assert.deepEqual(await pressed(), ['false', 'true'])
    await page.click('[data-channel="stable"]')
    await page.waitForFunction(() => document.querySelector('#meta dd')?.textContent === 'stable')
    assert.equal(new URL(page.url()).search, '')
    ok('the toggle switches channel, and the address follows')
  })
  await withPage(samples, async (page) => {
    assert.equal((await metaOf(page)).Revision, '15')
  }, { path: '/models/?channel=alpha' })
  await withPage(samples, async (page) => {
    assert.equal((await metaOf(page)).Revision, '12')
  }, { path: '/models/?channel=%3Cb%3Enightly' })
  ok('a link opens its channel, and a channel the page does not know opens stable')

  // A hostile catalog is text, and only text.
  const hostile = sampleCatalogs(checkout).stable
  const evil = '<img src=x onerror="window.__pwned=1">'
  Object.assign(hostile.presets[0], { name: evil, model: '"><script>window.__pwned=1</script>', effort: 'max<b>x</b>' })
  hostile.presets.push(
    { id: 'p1', name: 'Proto', label: 'x', kind: '__proto__', model: 'm', effort: 'high', description: 'x' },
    { id: 'p2', name: '<u>Tier</u>', label: 'x', kind: '<svg onload=window.__pwned=1>', model: 'm2', effort: 'low', description: 'x' },
  )
  hostile.tierRules.push({ harness: '<svg onload=window.__pwned=1>', model: 'm2', defaultTier: 'light', efforts: { low: '<u>tier</u>' } })
  hostile.modelLabels.m = '<i>L</i> &amp; <script>window.__pwned=1</script>'
  hostile.publishedAt = '<b>soon</b>'
  hostile.minAppVersion = '<script>window.__pwned=1</script>'
  const evilDir = folder()
  put(evilDir, 'stable', hostile)
  await withPage(evilDir, async (page) => {
    assert.equal(await page.evaluate(() => window.__pwned), undefined, 'no script ran')
    assert.equal(await page.locator('main img, main svg, main script, main b, main u, main i, #meta *:not(div):not(dt):not(dd)').count(), 0, 'no element was made from the catalog')
    const text = await page.locator('main').innerText()
    for (const shown of [evil, '"><script>window.__pwned=1</script>', 'max<b>x</b>', '<u>Tier</u>', '<svg onload=window.__pwned=1>', '<u>tier</u>', '<b>soon</b>', '__proto__']) {
      assert.ok(text.includes(shown), `${shown} is shown as written`)
    }
    assert.ok((await page.locator('main').innerText()).includes('<i>L</i> &amp; <script>'), 'a label is shown as written')
    ok('a hostile catalog shows as text: no script ran, no element came from it')
  })

  // The one sentence, whatever is wrong with the file.
  const stable = sampleCatalogs(checkout).stable
  const without = (key) => { const { [key]: _gone, ...rest } = stable; return rest }
  const broken = {
    'a missing file': null,
    'something that is not JSON': 'nope',
    'JSON that is not a catalog': [],
    'another type': { ...stable, type: 'consensflow.something' },
    'a newer schema': { ...stable, schemaVersion: 2 },
    'another channel': { ...stable, channel: 'alpha' },
    'a revision of 0': { ...stable, revision: 0 },
    'no tier rules': without('tierRules'),
    'presets that are not a list': { ...stable, presets: {} },
    'more presets than the app takes': { ...stable, presets: Array.from({ length: 2049 }, () => stable.presets[0]) },
    'a preset with no kind': { ...stable, presets: [{ ...stable.presets[0], kind: undefined }] },
    'a preset that names its harness, not its kind': { ...stable, presets: [{ ...stable.presets[0], kind: undefined, harness: 'devin' }] },
    'a preset with no name': { ...stable, presets: [{ ...stable.presets[0], name: '' }] },
    'a preset with an effort and a thinking level': { ...stable, presets: [{ ...stable.presets[0], thinking: 'high' }] },
    'a designer that is not true or false': { ...stable, presets: [{ ...stable.presets[0], designer: 'yes' }] },
    'a tier rule that names no tier': { ...stable, tierRules: [{ ...stable.tierRules[0], defaultTier: '' }] },
  }
  for (const [what, body] of Object.entries(broken)) {
    const dir = folder()
    if (body !== null) put(dir, 'stable', body)
    await withPage(dir, async (page, warnings) => {
      assert.equal(await page.locator('#unavailable').innerText(), SENTENCE, what)
      assert.equal(await page.locator('.harness, #meta:visible, #jump:visible').count(), 0, `${what}: nothing else on the page`)
      assert.equal(await page.locator('#channels:visible').count(), 1, `${what}: the toggle stays`)
      assert.equal(warnings.length, 1, `${what}: the reason is in the console`)
    })
  }
  ok(`the one sentence for ${Object.keys(broken).length} kinds of missing or unreadable file`)

  // A channel that is missing does not take the other with it.
  const half = folder()
  put(half, 'stable', stable)
  await withPage(half, async (page) => {
    await page.click('[data-channel="alpha"]')
    await page.waitForSelector('#unavailable:not([hidden])')
    assert.equal(await page.locator('.harness').count(), 0)
    await page.click('[data-channel="stable"]')
    await page.waitForSelector('.harness')
    assert.equal(await page.locator('#unavailable:visible').count(), 0)
    ok('a missing alpha says so, and stable comes back')
  })

  if (shots) await screenshots(samples)
}

async function screenshots(samples) {
  mkdirSync(shots, { recursive: true })
  const empty = folder()
  const views = [['1280', { width: 1280, height: 900 }], ['390', { width: 390, height: 844 }]]
  for (const [width, viewport] of views) {
    for (const colorScheme of ['dark', 'light']) {
      await withPage(samples, async (page) => {
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `no sideways scroll at ${width}`)
        await page.screenshot({ path: join(shots, `models-${width}-${colorScheme}.png`) })
        await page.screenshot({ path: join(shots, `models-${width}-${colorScheme}-full.png`), fullPage: true })
      }, { viewport, colorScheme })
    }
    await withPage(empty, (page) => page.screenshot({ path: join(shots, `models-${width}-missing.png`) }), { viewport })
  }
  ok(`screenshots in ${shots}`)
}

const browser = await chromium.launch()
const failures = []
try {
  await main()
} catch (error) {
  failures.push(error)
} finally {
  await browser.close()
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}
if (failures.length) {
  console.error(failures[0])
  process.exit(1)
}
