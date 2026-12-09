/**
 * Pin the review-policy lint gates: `review-rules` and `review-schema-fixtures`.
 *
 * The cases run the real Makefile targets with `UV` pointed at a fake that
 * records each invocation and exits as instructed, so they check how the
 * recipes wire their inputs and exit statuses without the network access the
 * real validators need. They prove that a `REVIEW_RULES` override reaches
 * every validator unchanged, even when the path contains shell syntax; that a
 * validator failure fails the target; that the fixture gate requires every
 * `reject/` fixture to be rejected; and that `make lint` reaches both targets.
 * The validators' own behaviour is out of scope.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, test } from 'bun:test'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES = 'tests/fixtures/review-policy'
const CODERABBIT_SCHEMA = 'https://www.coderabbit.ai/integrations/schema.v2.json'
const DAKAR_SCHEMA = 'schemas/dakar-review-policy.schema.json'
const ARGUMENT_SEPARATOR = '\u001F'

/**
 * A stand-in for `uv` that appends one line per invocation, with arguments
 * separated by U+001F. It exits 1 when its last argument contains
 * `FAKE_UV_FAIL_MATCH`, and otherwise with `FAKE_UV_EXIT` (default 0).
 */
const FAKE_UV = `#!/bin/sh
for arg in "$@"; do printf '%s\\037' "$arg"; done >> "$FAKE_UV_LOG"
printf '\\n' >> "$FAKE_UV_LOG"
for last in "$@"; do :; done
if [ -n "$FAKE_UV_FAIL_MATCH" ]; then
  case "$last" in *"$FAKE_UV_FAIL_MATCH"*) exit 1 ;; esac
fi
exit "\${FAKE_UV_EXIT:-0}"
`

let workspace

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'dakar-review-rules-gate-'))
  writeFileSync(join(workspace, 'uv'), FAKE_UV)
  chmodSync(join(workspace, 'uv'), 0o755)
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true })
})

/**
 * Run a Make target against the fake `uv`.
 *
 * `MAKEFLAGS` and `MFLAGS` are stripped because this suite itself runs under
 * `make test`, and inherited flags would change how the target behaves.
 *
 * @param {string[]} makeArguments - target and variable assignments.
 * @param {Record<string, string>} [fakeEnvironment] - controls for the fake.
 * @returns {{ status: number | null, stderr: string, calls: string[][] }} the
 *   exit status, standard error, and the argument list of each fake call.
 */
function runWithFakeUv(makeArguments, fakeEnvironment = {}) {
  const { MAKEFLAGS, MFLAGS, ...inherited } = process.env
  const log = join(workspace, 'calls.log')
  writeFileSync(log, '')
  const completed = spawnSync('make', [...makeArguments, `UV=${join(workspace, 'uv')}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...inherited, ...fakeEnvironment, FAKE_UV_LOG: log },
  })
  const calls = readFileSync(log, 'utf8').split('\n').filter((line) => line !== '')
    .map((line) => line.split(ARGUMENT_SEPARATOR).slice(0, -1))
  return { status: completed.status, stderr: completed.stderr, calls }
}

/** Lists one fixture directory's YAML files as repository-relative paths. */
function fixturePaths(kind, prefix = '') {
  return readdirSync(join(REPO_ROOT, FIXTURES, kind))
    .filter((name) => name.startsWith(prefix) && name.endsWith('.yaml'))
    .toSorted()
    .map((name) => `${FIXTURES}/${kind}/${name}`)
}

test('review-rules passes an overridden path unchanged to every validator', () => {
  // Quotes, a backtick, and a semicolon would break a path spliced into shell
  // syntax. A `$` is omitted because Make itself expands it in a command-line
  // variable, before any shell sees the value.
  const rules = join(workspace, 'rules "draft" `x`;.yaml')
  const { status, calls } = runWithFakeUv(['review-rules', `REVIEW_RULES=${rules}`])

  assert.equal(status, 0)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map((call) => call.at(-1)), [rules, rules, rules])
  assert.ok(calls[0].includes('yamllint==1.38.0'), 'the first validator is yamllint')
  assert.ok(calls[1].includes(CODERABBIT_SCHEMA), 'the second validator uses CodeRabbit\'s schema')
  assert.ok(calls[2].includes(DAKAR_SCHEMA), 'the third validator uses Dakar\'s schema')
})

test('review-rules fails as soon as a validator fails', () => {
  const { status, calls } = runWithFakeUv(['review-rules'], { FAKE_UV_EXIT: '3' })

  assert.notEqual(status, 0)
  assert.equal(calls.length, 1)
})

test('review-schema-fixtures checks every fixture against the right schema', () => {
  const { status, calls } = runWithFakeUv(['review-schema-fixtures'], { FAKE_UV_FAIL_MATCH: '/reject/' })
  const [coderabbit, dakar, ...rejections] = calls

  assert.equal(status, 0)
  assert.ok(coderabbit.includes(CODERABBIT_SCHEMA))
  assert.deepEqual(coderabbit.slice(coderabbit.indexOf(CODERABBIT_SCHEMA) + 1), fixturePaths('accept', 'coderabbit-'))
  assert.ok(dakar.includes(DAKAR_SCHEMA))
  assert.deepEqual(dakar.slice(dakar.indexOf(DAKAR_SCHEMA) + 1), fixturePaths('accept'))
  assert.deepEqual(rejections.map((call) => call.at(-1)), fixturePaths('reject'))
  assert.ok(rejections.every((call) => call.includes(DAKAR_SCHEMA)))
})

test('review-schema-fixtures fails when a reject fixture validates', () => {
  const { status, stderr } = runWithFakeUv(['review-schema-fixtures'])

  assert.notEqual(status, 0)
  assert.match(stderr, /reject\/[^:]+\.yaml: expected a schema violation/u)
})

test('make lint reaches both policy gates', () => {
  const { MAKEFLAGS, MFLAGS, ...env } = process.env
  const recipes = spawnSync('make', ['--dry-run', 'lint'], { cwd: REPO_ROOT, encoding: 'utf8', env }).stdout

  assert.match(recipes, /npm run lint:review-yaml -- "\$REVIEW_RULES"/u)
  assert.match(recipes, /npm run --silent lint:policy-schema -- "\$fixture"/u)
})
