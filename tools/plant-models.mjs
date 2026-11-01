#!/usr/bin/env node
/**
 * Plants for the Supported models page's rule for a model's label, and a proof that
 * tools/check-models.mjs catches each. A plant breaks one line of the page's rule in a
 * COPY of the site (never in this one), runs the check on the copy, and wants it red,
 * naming the models that plant makes wrong:
 *
 *   node tools/plant-models.mjs ../../consensflow
 *
 * First a control: the copy as it is must pass, so a red is the plant's. A plant whose
 * line is no longer in the page is STALE and fails the run, so a plant cannot rot into
 * one that breaks nothing. Exits 1 on a stale plant, a plant the check does not catch,
 * or a red that does not name what it should.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SITE = resolve(fileURLToPath(new URL('..', import.meta.url)))
const checkout = resolve(process.argv[2] ?? '../../consensflow')

/** [name, the page's line, what the plant makes it, what the red must name]. */
const PLANTS = [
  ['a model spelled another way is never found',
    "return hasOwn.call(labels.byModel, same) && isText(labels.byModel[same]) ? labels.byModel[same] : '';",
    "return '';",
    ['Devin claude-5-fable:', 'Devin kimi-k2-6:', 'Devin deepseek-v4-1-flash-1017:', 'devin acme-4-2-fable:']],
  ['a dotted version and a dashed one are two models',
    '.split(/[-.]/)',
    '.split(/-/)',
    ['Devin kimi-k2-6:', 'claude-code acme-fable-4-2:', 'codex zed-v2-4-pro-0615:']],
  ['the generation must come where the family has it',
    '(/^[0-9]+$/.test(part) ? numbers : words).push(part)',
    'words.push(part)',
    ['Devin claude-5-fable:', 'devin acme-4-2-fable:']],
  ['the numbers of a model come in any order',
    "numbers.join('.')",
    "numbers.sort().join('.')",
    ['devin acme-quill-1-3:']],
  ['of two names for one model, the first is taken',
    'byModel[model] = model in byModel ? null : modelLabels[key];',
    'byModel[model] = model in byModel ? byModel[model] : modelLabels[key];',
    ['devin acme-2-1-ink:']],
  ['the key an id spells exactly no longer wins',
    'var keys = [model, tail];',
    'var keys = [];',
    ['pi acme-ink-2.1:']],
]

const temps = []
/** A copy of the site without its history, to plant in. */
function copy() {
  const dir = mkdtempSync(join(tmpdir(), 'models-plant-'))
  temps.push(dir)
  cpSync(SITE, dir, { recursive: true, filter: (path) => !/[\\/]\.git([\\/]|$)/.test(path) })
  return dir
}
/** Runs the check on the site at `dir`. */
const check = (dir) => spawnSync(process.execPath, [join(dir, 'tools', 'check-models.mjs'), checkout], { encoding: 'utf8', timeout: 600_000 })

let bad = 0
const say = (verdict, what, more = '') => { console.log(`${verdict.padEnd(11)} ${what}${more ? `\n${' '.repeat(12)}${more}` : ''}`); if (verdict !== 'caught' && verdict !== 'control ok') bad += 1 }
try {
  const control = check(copy())
  if (control.status === 0) say('control ok', 'the page as it is passes the check')
  else say('CONTROL RED', 'the page as it is fails the check, so no plant can be told from it', (control.stdout + control.stderr).split('\n').slice(-12).join('\n'))

  for (const [name, find, replace, names] of PLANTS) {
    const dir = copy()
    const page = join(dir, 'models', 'index.html')
    const html = readFileSync(page, 'utf8')
    if (html.split(find).length !== 2) { say('STALE', name, `the page does not hold this line exactly once: ${find}`); continue }
    writeFileSync(page, html.replace(find, () => replace))
    const run = check(dir)
    const out = run.stdout + run.stderr
    if (run.status !== 1) say('NOT CAUGHT', name, `the check exited ${run.status}`)
    else if (names.some((n) => !out.includes(n))) say('WRONG RED', name, `the red does not name: ${names.filter((n) => !out.includes(n)).join(', ')}`)
    else say('caught', name, `named ${names.join(' | ')}`)
  }
} finally {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true })
}
process.exit(bad ? 1 : 0)
