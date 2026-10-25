#!/usr/bin/env node
/**
 * Sample catalogs for the Supported models page (models/index.html), made from
 * the app itself, against a ConsensFlow checkout:
 *
 *   node tools/models-sample.mjs ../../consensflow /tmp/models-sample
 *
 * writes stable.json and alpha.json, in the shape of schema 1: the app's
 * presets (crates/cf-catalog/data/presets.json), and a tier rule for each
 * harness and model, worked out from the tier the app itself gives every
 * preset (crates/cf-catalog/tests/goldens/catalog.json). The alpha file has a
 * higher revision and one more agent, so a switch to it shows.
 *
 * These are UNSIGNED samples, for a local preview and the page's check. The
 * app trusts only what `cargo xtask catalog publish` signs and writes into
 * catalog/, so this tool refuses to write there.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SITE = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** The catalogs of both channels, from the app checkout at `checkout`; `ruleWord` is `harness` or `kind`. */
export function sampleCatalogs(checkout, ruleWord = 'harness') {
  const read = (path) => JSON.parse(readFileSync(join(checkout, 'crates', 'cf-catalog', path), 'utf8'))
  const { presets, modelLabels } = read('data/presets.json')
  const goldens = read('tests/goldens/catalog.json')
  const tiers = new Map(Object.values(goldens.catalog).flat().map((e) => [e.preset, e.profile.workTier]))

  // A tier rule names its harness as the app's evaluator does (claude, where a preset's kind says
  // claude-code), or as `kind` does, to hold the page to either.
  const rules = new Map()
  const agents = presets.map(({ preset, ...agent }) => {
    const { kind } = agent
    const tier = tiers.get(preset)
    if (!tier) throw new Error(`the goldens have no tier for ${preset}`)
    if (!agent.designer) {
      const key = `${kind}\n${agent.model}`
      const rule = rules.get(key) ?? { [ruleWord]: kind === 'claude-code' && ruleWord === 'harness' ? 'claude' : kind, model: agent.model, defaultTier: 'light', efforts: {} }
      const effort = agent.effort ?? agent.thinking
      if (effort) rule.efforts[effort] = tier
      else rule.defaultTier = tier
      rules.set(key, rule)
    }
    return agent
  })

  const catalog = (channel, revision, publishedAt, extra = []) => ({
    type: 'consensflow.catalog',
    schemaVersion: 1,
    channel,
    revision,
    publishedAt,
    minAppVersion: '3.0.6-alpha.3',
    presets: [...agents, ...extra.map((e) => e.agent)],
    modelLabels,
    tierRules: [...rules.values(), ...extra.map((e) => e.rule)],
    retiredPresets: [],
  })
  const added = {
    agent: { id: 'sample-alpha', name: 'Sample alpha', label: 'Codex Sample HIGH', kind: 'codex', model: 'sample-model', effort: 'high', description: 'Only in the alpha sample.' },
    rule: { [ruleWord]: 'codex', model: 'sample-model', defaultTier: 'light', efforts: { high: 'complex' } },
  }
  return {
    stable: catalog('stable', 12, '2026-10-25T09:00:00Z'),
    alpha: catalog('alpha', 15, '2026-10-25T12:30:00Z', [added]),
  }
}

/** Writes the samples as `<channel>.json` into `dir`, which is never the site's catalog/. */
export function writeSamples(checkout, dir, ruleWord) {
  const out = resolve(dir)
  if (out === join(SITE, 'catalog')) {
    throw new Error('Refusing to write into the site\'s catalog/: only `cargo xtask catalog publish` writes signed catalogs there')
  }
  mkdirSync(out, { recursive: true })
  for (const [channel, catalog] of Object.entries(sampleCatalogs(checkout, ruleWord))) {
    writeFileSync(join(out, `${channel}.json`), `${JSON.stringify(catalog, null, 2)}\n`)
  }
  return out
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [checkout, dir] = process.argv.slice(2)
  if (!checkout || !dir) {
    console.error('usage: node tools/models-sample.mjs <ConsensFlow checkout> <folder>')
    process.exit(2)
  }
  console.log(`wrote the unsigned samples to ${writeSamples(resolve(checkout), dir)}`)
}
