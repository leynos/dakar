/**
 * Pin the harvester's Git adapter against throwaway repositories.
 *
 * The cases cover resolving a round's base with real Git (including a target
 * branch that moved after the branch point), reading changed paths
 * NUL-delimited, listing the commits pushed after a head, telling a missing
 * commit from a failing repository, and keeping the network step separate:
 * only `fetchCommits` and `refreshDefaultBranch` reach the remote, so the
 * history questions must still answer when the remote is gone. GitHub is never
 * contacted.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import {
  commitsAfter,
  DEFAULT_BRANCH_REF,
  describeDiff,
  fetchCommits,
  hasCommit,
  refreshDefaultBranch,
} from '../scripts/coderabbit-clone.mjs'
import { countFileKinds } from '../scripts/coderabbit-rounds.mjs'
import { git } from '../scripts/git-process.mjs'
import { commit } from './helpers/rounds-sandbox.mjs'

/** Make an empty directory that is removed when the test finishes. */
function scratch(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Make a repository on `main` with a committer configured. */
function initRepository() {
  const repo = scratch('dakar-rounds-')
  git(repo, ['init', '--quiet', '-b', 'main'])
  git(repo, ['config', 'user.name', 'Dakar test'])
  git(repo, ['config', 'user.email', 'dakar@example.invalid'])
  return repo
}

/** Make a bare clone of a repository, so its remote is the repository. */
function bareCloneOf(repo) {
  const clone = join(scratch('dakar-rounds-clone-'), 'clone')
  git(repo, ['clone', '--quiet', '--bare', '--no-local', repo, clone])
  return clone
}

describe('describeDiff and commitsAfter', () => {
  /** A branch with two commits, and a target branch that moved afterwards. */
  function movedTarget() {
    const repo = initRepository()
    const forkPoint = commit(repo, 'README.md', 'one\n')
    git(repo, ['switch', '--quiet', '-c', 'feature'])
    const first = commit(repo, 'lib.rs', 'fn main() {}\n')
    const head = commit(repo, 'notes.md', 'notes\n')
    git(repo, ['switch', '--quiet', 'main'])
    const movedTip = commit(repo, 'README.md', 'two\n')
    return { repo, forkPoint, first, head, movedTip }
  }

  test('reviews from the merge base when the recorded base is the moved target tip', () => {
    const { repo, forkPoint, head, movedTip } = movedTarget()

    const diff = describeDiff(repo, movedTip, head)

    assert.equal(diff.base, forkPoint)
    assert.deepEqual(diff.paths, ['lib.rs', 'notes.md'])
    assert.match(diff.shortstat, /2 files changed/u)
  })

  test('reads changed paths verbatim, including names Git would quote', () => {
    const repo = initRepository()
    const base = commit(repo, 'README.md', 'one\n')
    commit(repo, 'café.ts', 'export {}\n')
    commit(repo, 'plain.ts', 'export {}\n')
    const head = commit(repo, 'with space.md', 'text\n')

    const { paths } = describeDiff(repo, base, head)

    assert.deepEqual(paths, ['café.ts', 'plain.ts', 'with space.md'])
    assert.deepEqual(countFileKinds(paths), { docs: 1, typescript: 2 })
  })

  test('lists every commit after the head that the tips reach, and keeps a tip the clone lacks', () => {
    const { repo, forkPoint, first, head, movedTip } = movedTarget()
    git(repo, ['switch', '--quiet', 'feature'])
    const second = commit(repo, 'second.md', 'two\n')
    const third = commit(repo, 'third.md', 'three\n')
    const absent = 'f'.repeat(40)

    assert.deepEqual(commitsAfter(repo, head, [forkPoint, first, head]), [])
    assert.deepEqual(commitsAfter(repo, head, [forkPoint, movedTip, absent]), [movedTip, absent])
    assert.deepEqual(new Set(commitsAfter(repo, head, [third])), new Set([second, third]))
  })

  test('leaves out the history of excluded commits that a later merge brought in', () => {
    const { repo, head, movedTip } = movedTarget()
    git(repo, ['switch', '--quiet', 'feature'])
    git(repo, ['merge', '--quiet', '--no-ff', '-m', 'merge main', 'main'])
    const merged = git(repo, ['rev-parse', 'HEAD'])

    assert.deepEqual(new Set(commitsAfter(repo, head, [merged])), new Set([merged, movedTip]))
    assert.deepEqual(commitsAfter(repo, head, [merged], [movedTip]), [merged])
  })

  test('throws, rather than reporting a later commit, when Git cannot read the history', () => {
    const { repo, forkPoint } = movedTarget()
    const missingHead = 'e'.repeat(40)

    assert.throws(() => commitsAfter(repo, missingHead, [forkPoint]), /git rev-list .* failed/u)
    assert.throws(() => commitsAfter(scratch('dakar-rounds-empty-'), forkPoint, [forkPoint]), /git rev-parse --verify failed/u)
  })

  test('answers from the clone without contacting a remote that no longer exists', () => {
    const { repo, forkPoint, head, movedTip } = movedTarget()
    const clone = bareCloneOf(repo)
    git(clone, ['remote', 'set-url', 'origin', join(tmpdir(), 'dakar-no-such-remote')])

    assert.deepEqual(commitsAfter(clone, head, [forkPoint, movedTip]), [movedTip])
    assert.equal(describeDiff(clone, movedTip, head).base, forkPoint)
    assert.doesNotThrow(() => fetchCommits(clone, [forkPoint, head, movedTip]))
  })
})

describe('hasCommit', () => {
  test('tells a missing commit from a repository that cannot answer', () => {
    const repo = initRepository()
    const present = commit(repo, 'README.md', 'one\n')

    assert.equal(hasCommit(repo, present), true)
    assert.equal(hasCommit(repo, 'f'.repeat(40)), false)
    assert.throws(() => hasCommit(scratch('dakar-rounds-empty-'), present), /git rev-parse --verify failed/u)
  })
})

describe('the network steps', () => {
  test('fetchCommits brings in a commit the clone lacks', () => {
    const origin = initRepository()
    commit(origin, 'README.md', 'one\n')
    const clone = bareCloneOf(origin)
    const later = commit(origin, 'later.md', 'later\n')
    assert.equal(hasCommit(clone, later), false)

    fetchCommits(clone, [later])

    assert.equal(hasCommit(clone, later), true)
  })

  test('fetchCommits throws with the fetch diagnostic when the remote is unreachable', () => {
    const origin = initRepository()
    commit(origin, 'README.md', 'one\n')
    const clone = bareCloneOf(origin)
    git(clone, ['remote', 'set-url', 'origin', join(tmpdir(), 'dakar-no-such-remote')])

    assert.throws(() => fetchCommits(clone, ['f'.repeat(40)]), /git fetch --quiet failed/u)
  })

  test('refreshDefaultBranch tracks the remote default branch, not the clone HEAD', () => {
    const origin = initRepository()
    commit(origin, 'README.md', 'one\n')
    const clone = bareCloneOf(origin)
    const tip = commit(origin, 'later.md', 'later\n')

    const ref = refreshDefaultBranch(clone)

    assert.equal(ref, DEFAULT_BRANCH_REF)
    assert.equal(git(clone, ['rev-parse', ref]), tip)
    assert.notEqual(git(clone, ['rev-parse', 'HEAD']), tip)
  })
})
