/**
 * Exercise the CodeRabbit round harvester's `tag` command at the command
 * boundary.
 *
 * The safeguards under test: both planned tags are checked before either is
 * created; the workflows read are those on the remote's current default
 * branch, even when the cached clone is stale, and those at each tag's target
 * commit; a failed refresh or listing refuses the tag; a record belonging to
 * another repository is never used; and each created tag points at the right
 * commit. The sandbox in `tests/helpers/rounds-sandbox.mjs` supplies a fake
 * `gh` and a local source repository, so no test contacts GitHub.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import { DEFAULT_BRANCH_REF, triggeringWorkflows } from '../scripts/coderabbit-clone.mjs'
import { commit, git, PR, REPO, roundFixtures, runCli, sandbox } from './helpers/rounds-sandbox.mjs'

const BASE_TAG = 'refs/tags/dakar-eval/pr-7-base'
const HEAD_TAG = 'refs/tags/dakar-eval/pr-7-head'
const ROUND = ['--round', `${REPO}#${PR}`]

/** Record the round so it can be tagged. */
function recorded(box) {
  const result = runCli(box, roundFixtures(box), ['record', ...ROUND])
  assert.equal(result.status, 0, result.stderr)
}

/** Each refusal must hold with and without `--dry-run`. */
const modes = [[[]], [['--dry-run']]]

describe('tag', () => {
  test('a dry run reports the planned tags and commits and sends no mutation', () => {
    const box = sandbox()
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', '--dry-run', ...ROUND])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(
      result.stdout,
      `${REPO} ${BASE_TAG} ${box.base}: would create\n${REPO} ${HEAD_TAG} ${box.head}: would create\n`,
    )
    assert.deepEqual(result.requests, ['tags'])
  })

  test('a dry run keeps its documented contract: one read-only GitHub query, and only the clone cache changes', () => {
    const box = sandbox()
    recorded(box)
    const tip = commit(box.source, 'NOTES.md', 'a commit pushed after the clone was cached\n')
    const refs = () => git(box.clone, ['for-each-ref', '--format=%(refname) %(objectname)'])
    const before = { refs: refs(), records: readdirSync(box.records), record: readFileSync(join(box.records, 'widget-pr-7.json'), 'utf8'), corpus: readFileSync(box.corpus, 'utf8') }

    const result = runCli(box, roundFixtures(box), ['tag', '--dry-run', ...ROUND])

    assert.equal(result.status, 0, result.stderr)
    // GitHub: the round's existing tags are read; no mutation is sent.
    assert.deepEqual(result.calls.map(({ kind, owner, name, prefix }) => ({ kind, owner, name, prefix })), [
      { kind: 'tags', owner: 'example', name: 'widget', prefix: 'pr-7-' },
    ])
    assert.deepEqual(result.mutations, [])
    // The clone cache: the remote's default branch is fetched into its own ref and nothing else moves.
    assert.equal(git(box.clone, ['rev-parse', DEFAULT_BRANCH_REF]), tip)
    assert.equal(refs(), `${before.refs}\n${DEFAULT_BRANCH_REF} ${tip}`.split('\n').toSorted().join('\n'))
    // The harvester's own files are untouched.
    assert.deepEqual(readdirSync(box.records), before.records)
    assert.equal(readFileSync(join(box.records, 'widget-pr-7.json'), 'utf8'), before.record)
    assert.equal(readFileSync(box.corpus, 'utf8'), before.corpus)
  })

  test('creates each missing tag at its own commit with one mutation', () => {
    const box = sandbox()
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', ...ROUND])

    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.requests, ['tags', 'createRef', 'createRef'])
    assert.deepEqual(result.mutations, [
      { repo: 'R_1', name: BASE_TAG, oid: box.base },
      { repo: 'R_1', name: HEAD_TAG, oid: box.head },
    ])
  })

  test.each(modes)('refuses when a workflow would run on every tag creation, before any GitHub request (flags %j)', (flags) => {
    const box = sandbox({ workflow: 'on: create\njobs: {}\n' })
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      /would trigger workflows:\n\.github\/workflows\/ci\.yml: create runs on every tag creation \(default branch\)/u,
    )
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses when a workflow selects only the base tag, creating neither (flags %j)', (flags) => {
    const box = sandbox({ workflow: "on:\n  push:\n    tags: ['dakar-eval/pr-7-base']\njobs: {}\n" })
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /push tags filter selects dakar-eval\/pr-7-base/u)
    assert.doesNotMatch(result.stderr, /selects dakar-eval\/pr-7-head/u)
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses when only the head commit carries a workflow that runs on creation (flags %j)', (flags) => {
    const box = sandbox({ headWorkflow: 'on: create\njobs: {}\n' })
    recorded(box)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, new RegExp(`ci\\.yml: create runs on every tag creation \\(commit ${box.head.slice(0, 8)}\\)`, 'u'))
    assert.doesNotMatch(result.stderr, /\(default branch\)/u)
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses a trigger the remote gained after the clone was cached (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    assert.equal(runCli(box, roundFixtures(box), ['tag', '--dry-run', ...ROUND]).status, 0)
    commit(box.source, '.github/workflows/ci.yml', 'on: create\njobs: {}\n')

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /ci\.yml: create runs on every tag creation \(default branch\)/u)
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses when the default branch cannot be refreshed, rather than trusting the cache (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    git(box.clone, ['remote', 'set-url', 'origin', join(box.root, 'gone')])

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /^example\/widget: could not check the workflows a tag would trigger: git fetch --quiet failed/u)
    assert.deepEqual(result.requests, [])
  })

  test.each(modes)('refuses a record that belongs to another repository (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    writeFileSync(join(box.records, 'widget-pr-7.json'), `${JSON.stringify({ repo: 'other-owner/widget', pr: PR })}\n`)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /records other-owner\/widget, not example\/widget/u)
    assert.deepEqual(result.requests, [])
  })

  test('asks only for the round\'s tags and ignores another round that matches as a substring', () => {
    const box = sandbox()
    recorded(box)
    const fixtures = roundFixtures(box)
    // GitHub's ref query matches substrings, so pr-7- also returns spr-7-base.
    fixtures.tags.repository.refs.nodes = [{ name: 'spr-7-base', target: { oid: box.later } }]

    const result = runCli(box, fixtures, ['tag', '--dry-run', ...ROUND])

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.tagQueries.length, 1)
    assert.equal(result.tagQueries[0].prefix, 'pr-7-')
    assert.match(result.stdout, /pr-7-base [0-9a-f]{40}: would create/u)
  })

  test.each(modes)('refuses when an existing tag points at another commit (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    const fixtures = roundFixtures(box)
    fixtures.tags.repository.refs.nodes = [{ name: 'pr-7-base', target: { oid: box.later } }]

    const result = runCli(box, fixtures, ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.ok(
      result.stderr.includes(`${BASE_TAG} already points at ${box.later}, not ${box.base}`),
      result.stderr,
    )
    assert.ok(!result.requests.includes('createRef'))
  })

  test.each(modes)('names the repository and the failed command when the clone is unusable (flags %j)', (flags) => {
    const box = sandbox()
    recorded(box)
    rmSync(box.clone, { recursive: true, force: true })
    mkdirSync(box.clone)

    const result = runCli(box, roundFixtures(box), ['tag', ...flags, ...ROUND])

    assert.notEqual(result.status, 0)
    assert.match(
      result.stderr,
      /^example\/widget: could not check the workflows a tag would trigger: git fetch --quiet failed \(exit 128\): fatal: not a git repository/u,
    )
    assert.deepEqual(result.requests, [])
  })

  test('a failed workflow listing throws instead of reporting no workflows', () => {
    const notARepository = mkdtempSync(join(tmpdir(), 'dakar-rounds-not-git-'))
    onTestFinished(() => rmSync(notARepository, { recursive: true, force: true }))

    assert.throws(
      () => triggeringWorkflows(notARepository, 'dakar-eval/pr-7-head', 'HEAD'),
      /git ls-tree --name-only failed/u,
    )
  })
})
