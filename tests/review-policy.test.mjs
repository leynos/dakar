/**
 * Verify parsing and normalization of Dakar review policy files.
 *
 * The tests pin the CodeRabbit v2 semantics that issue #37 adopts: custom
 * checks are read from `reviews.pre_merge_checks`, `mode` defaults to
 * `warning`, `mode: off` and empty checks are dropped, and the legacy
 * top-level location still works but warns.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'bun:test'

import { parseReviewPolicy, readReviewPolicy } from '../scripts/review-policy.mjs'

const CONFIG_PATH = '/repo/.coderabbit.yaml'

/** Parses inline YAML with the shared diagnostic path. */
function parse(source) {
  return parseReviewPolicy(source, { configPath: CONFIG_PATH })
}

/** Builds YAML placing custom-check entries at the CodeRabbit v2 location. */
function v2Checks(entries) {
  return `reviews:\n  pre_merge_checks:\n    custom_checks:\n${entries}`
}

test('supported fields normalize from the CodeRabbit v2 layout', () => {
  const policy = parse(`
language: en-GB
tone_instructions: Be direct.
early_access: true
reviews:
  profile: assertive
  request_changes_workflow: true
  path_instructions:
    - path: "**/*.{js,ts}"
      instructions: Keep modules cohesive.
  pre_merge_checks:
    title:
      mode: error
    custom_checks:
      - name: Tests
        mode: error
        command: make test
      - name: Advisory semantics
        instructions: Check the public contract.
`)

  assert.deepEqual(policy, {
    version: 1,
    language: 'en-GB',
    toneInstructions: 'Be direct.',
    profile: 'assertive',
    pathInstructions: [{
      policyRef: 'reviews.path_instructions[0]',
      path: '**/*.{js,ts}',
      instructions: 'Keep modules cohesive.',
    }],
    customChecks: [
      { gateId: 'gate-001-tests', name: 'Tests', blocking: true, command: 'make test' },
      {
        gateId: 'gate-002-advisory-semantics',
        name: 'Advisory semantics',
        blocking: false,
        instructions: 'Check the public contract.',
      },
    ],
    ignoredKeys: ['early_access', 'reviews.pre_merge_checks.title', 'reviews.request_changes_workflow'],
  })
})

test('the bundled df12 example applies every pre-merge check', () => {
  const source = readFileSync(new URL('../examples/df12-code-review.yaml', import.meta.url), 'utf8')
  const { policy, warnings } = readReviewPolicy(source, { configPath: 'examples/df12-code-review.yaml' })

  assert.equal(policy.customChecks.length, 15)
  assert.ok(policy.customChecks.every((check) => check.instructions !== undefined))
  assert.equal(policy.customChecks.filter((check) => check.blocking).length, 9)
  assert.ok(!policy.ignoredKeys.includes('reviews.pre_merge_checks'))
  assert.deepEqual(warnings, [])
})

test('the mode decides whether a check blocks or applies at all', () => {
  for (const [modeLine, expected] of [
    ['', [false]],
    ['        mode: warning\n', [false]],
    ['        mode: error\n', [true]],
    ['        mode: "off"\n', []],
  ]) {
    const policy = parse(v2Checks(`      - name: Check\n${modeLine}        command: make test\n`))
    assert.deepEqual(policy.customChecks.map((check) => check.blocking), expected, `mode line ${JSON.stringify(modeLine)}`)
  }
})

test('checks without guidance or a command are dropped but keep list positions', () => {
  const policy = parse(v2Checks(`      - name: Placeholder
      - {}
      - name: Kept
        instructions: Apply this.
`))

  assert.deepEqual(policy.customChecks, [
    { gateId: 'gate-003-kept', name: 'Kept', blocking: false, instructions: 'Apply this.' },
  ])
})

test('unnamed checks are named by list position', () => {
  const policy = parse(v2Checks('      - command: make lint\n'))
  assert.equal(policy.customChecks[0].name, 'Gate 1')
  assert.equal(policy.customChecks[0].gateId, 'gate-001-gate-1')
})

test('blank tone and path guidance contribute nothing', () => {
  const policy = parse(`
tone_instructions: "  "
reviews:
  path_instructions:
    - path: docs/**
      instructions: ""
    - path: src/**
      instructions: Prefer small functions.
`)

  assert.equal(policy.toneInstructions, undefined)
  assert.deepEqual(policy.pathInstructions, [
    { policyRef: 'reviews.path_instructions[1]', path: 'src/**', instructions: 'Prefer small functions.' },
  ])
})

test('omitted language and profile take the CodeRabbit defaults', () => {
  for (const source of ['', 'reviews: {}\n', 'reviews:\n  pre_merge_checks: {}\n']) {
    const policy = parse(source)
    assert.equal(policy.language, 'en-US')
    assert.equal(policy.profile, 'chill')
  }
})

test('the legacy top-level location normalizes identically and warns', () => {
  const entries = '    - name: Tests\n      mode: error\n      command: make test\n'
  const legacy = readReviewPolicy(`pre_merge_checks:\n  custom_checks:\n${entries}`, { configPath: CONFIG_PATH })
  const current = readReviewPolicy(v2Checks(entries.replaceAll(/^ {4}/gmu, '      ')), { configPath: CONFIG_PATH })

  assert.deepEqual(legacy.policy, current.policy)
  assert.deepEqual(current.warnings, [])
  assert.equal(legacy.warnings.length, 1)
  assert.match(legacy.warnings[0], /^\/repo\/\.coderabbit\.yaml: pre_merge_checks\.custom_checks is deprecated/u)
})

test('legacy checks survive a v2 pre_merge_checks block without custom_checks', () => {
  const policy = parse(`
pre_merge_checks:
  custom_checks:
    - name: Tests
      command: make test
reviews:
  pre_merge_checks:
    title:
      mode: warning
`)
  assert.deepEqual(policy.customChecks.map((check) => check.name), ['Tests'])
})

test('schema violations fail with the resolved path and field', () => {
  for (const [source, field] of [
    ['reviews:\n  path_instructions: wrong', 'reviews.path_instructions'],
    ['reviews:\n  path_instructions:\n    - path: 42\n      instructions: text', 'reviews.path_instructions[0].path'],
    [v2Checks('      - name: Check\n        mode: fatal\n'), 'reviews.pre_merge_checks.custom_checks[0].mode'],
    ['pre_merge_checks:\n  custom_checks:\n    - instruction: typo', 'pre_merge_checks.custom_checks[0].instruction'],
    ['pre_merge_checks:\n  custom_checks: []\nreviews:\n  pre_merge_checks:\n    custom_checks: []', 'pre_merge_checks.custom_checks'],
  ]) {
    assert.throws(() => parse(source), (error) =>
      error instanceof Error && error.message.startsWith(`${CONFIG_PATH}: invalid ${field}: `))
  }
})

test('malformed YAML and custom tags fail with the resolved path', () => {
  for (const source of ['reviews: [', 'value: !unsafe constructor']) {
    assert.throws(() => parse(source), /\/repo\/\.coderabbit\.yaml: invalid YAML/u)
  }
})

test('malformed YAML diagnostics never echo the source line', () => {
  const secret = 'sk-example-secret-that-must-not-reach-logs'
  assert.throws(() => parse(`reviews: [${secret}`), (error) =>
    error instanceof Error &&
    error.message.includes(`${CONFIG_PATH}: invalid YAML: could not parse at line`) &&
    !error.message.includes(secret))
})
