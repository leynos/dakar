/**
 * @file Verify Dakar review-configuration resolution.
 *
 * The tests exercise explicit paths and fallback precedence for the helper
 * shared by the CLI and the ODW workflow.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'bun:test'
import assert from 'node:assert/strict'

import { resolveReviewConfig } from '../scripts/review-config.mjs'

test('explicit config paths must exist', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const result = resolveReviewConfig({ repoRoot, config: 'missing.yaml' })

  assert.equal(result.ok, false)
  assert.equal(result.source, 'explicit')
  assert.match(result.error, /explicit config does not exist/u)
  assert.equal(result.checked.length, 1)
})

test('explicit and repository filename precedence remains stable', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const explicit = join(repoRoot, 'explicit.yaml')
  for (const [path, tone] of [
    ['.coderabbit.yaml', 'dot-yaml'],
    ['.coderabbit.yml', 'dot-yml'],
    ['coderabbit.yaml', 'plain-yaml'],
    ['coderabbit.yml', 'plain-yml'],
    ['explicit.yaml', 'explicit'],
  ]) {
    writeFileSync(join(repoRoot, path), `tone_instructions: ${tone}\n`)
  }

  const repository = resolveReviewConfig({ repoRoot })
  const selectedExplicit = resolveReviewConfig({ repoRoot, config: explicit })

  assert.equal(repository.config, join(repoRoot, '.coderabbit.yaml'))
  assert.equal(repository.policy.toneInstructions, 'dot-yaml')
  assert.equal(selectedExplicit.config, explicit)
  assert.equal(selectedExplicit.source, 'explicit')
  assert.equal(selectedExplicit.policy.toneInstructions, 'explicit')
})

test('repository config wins over user config', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-config-xdg-'))
  const repoConfig = join(repoRoot, '.coderabbit.yaml')
  const userConfig = join(xdgConfig, 'dakar', 'config.yaml')
  mkdirSync(join(xdgConfig, 'dakar'), { recursive: true })
  writeFileSync(repoConfig, 'tone_instructions: repo\n')
  writeFileSync(userConfig, 'tone_instructions: user\n')

  const result = resolveReviewConfig({
    repoRoot,
    env: { XDG_CONFIG_HOME: xdgConfig },
  })

  assert.equal(result.ok, true)
  assert.equal(result.source, 'repository')
  assert.equal(result.config, repoConfig)
  assert.equal(result.policy.toneInstructions, 'repo')
})

test('bundled example is used only when it exists', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-config-xdg-'))
  const packageRoot = mkdtempSync(join(tmpdir(), 'dakar-package-'))
  const bundledExample = join(packageRoot, 'examples', 'df12-code-review.yaml')
  mkdirSync(join(packageRoot, 'examples'), { recursive: true })
  writeFileSync(bundledExample, 'tone_instructions: bundled\n')

  const result = resolveReviewConfig({
    repoRoot,
    packageRoot,
    env: { XDG_CONFIG_HOME: xdgConfig },
  })

  assert.equal(result.ok, true)
  assert.equal(result.source, 'example')
  assert.equal(result.config, bundledExample)
  assert.equal(result.checked.at(-1), bundledExample)
})

test('missing bundled example returns a no-config failure', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-config-xdg-'))
  const packageRoot = mkdtempSync(join(tmpdir(), 'dakar-package-'))
  const bundledExample = join(packageRoot, 'examples', 'df12-code-review.yaml')

  const result = resolveReviewConfig({
    repoRoot,
    packageRoot,
    env: { XDG_CONFIG_HOME: xdgConfig },
  })

  assert.equal(result.ok, false)
  assert.equal(result.source, 'example')
  assert.equal(result.config, bundledExample)
  assert.equal(result.checked.at(-1), bundledExample)
  assert.match(result.error, /bundled example config does not exist/u)
})

test('resolution carries policy warnings and rejects invalid policy', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'dakar-config-repo-'))
  const legacy = join(repoRoot, 'legacy.yaml')
  const invalid = join(repoRoot, 'invalid.yaml')
  writeFileSync(legacy, 'pre_merge_checks:\n  custom_checks:\n    - command: make test\n')
  writeFileSync(invalid, 'reviews:\n  profile: loud\n')

  const warned = resolveReviewConfig({ repoRoot, config: legacy })
  const rejected = resolveReviewConfig({ repoRoot, config: 'invalid.yaml' })

  assert.equal(warned.ok, true)
  assert.equal(warned.warnings.length, 1)
  assert.match(warned.warnings[0], /pre_merge_checks\.custom_checks is deprecated/u)
  assert.equal(rejected.ok, false)
  assert.match(rejected.error, /invalid reviews\.profile: expected one of "quiet", "chill", "assertive"/u)
})
