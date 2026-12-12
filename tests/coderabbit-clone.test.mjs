/**
 * Pin the harvester's Git adapter against throwaway repositories.
 *
 * The cases cover resolving a round's base with real Git (including a target
 * branch that moved after the branch point), reading changed paths
 * NUL-delimited, listing the commits pushed after a head, telling a missing
 * commit from a failing repository, and keeping the network step separate:
 * only the named fetch steps reach the remote, so the history questions must
 * still answer when the remote is gone. A genuinely blob-filtered clone, made
 * by `ensureClone` from a local remote that allows filters, proves that the
 * blobs the diff and workflow questions read are fetched in explicit
 * preparation steps and that the questions themselves never fetch. GitHub is
 * never contacted.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import {
  commitsAfter,
  DEFAULT_BRANCH_REF,
  describeDiff,
  ensureClone,
  fetchCommits,
  fetchDiffBlobs,
  fetchWorkflowBlobs,
  hasCommit,
  refreshDefaultBranch,
  triggeringWorkflows,
} from '../scripts/coderabbit-clone.mjs'
import { countFileKinds } from '../scripts/coderabbit-corpus.mjs'
import { git, offlineEnvironment } from '../scripts/git-process.mjs'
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

describe('a blob-filtered clone', () => {
  const WORKFLOW = 'on:\n  push:\n    tags: ["dakar-eval/*"]\njobs: {}\n'

  /**
   * A remote that serves filtered clones, and the blobless clone `ensureClone`
   * makes of it, with commits on `main` that change two files and a workflow.
   */
  function bloblessClone() {
    const source = initRepository()
    const base = commit(source, 'README.md', 'one\n')
    commit(source, '.github/workflows/ci.yml', WORKFLOW)
    commit(source, 'src/lib.rs', 'fn main() {}\n')
    const head = commit(source, 'README.md', 'one\ntwo\n')
    return { ...cloneOf(source), base, head }
  }

  /** Serve a repository as a filtering remote, and make the blobless clone of it. */
  function cloneOf(source) {
    const remotes = scratch('dakar-rounds-remotes-')
    const remote = join(remotes, 'example', 'widget.git')
    git(remotes, ['clone', '--quiet', '--bare', '--no-local', source, remote])
    git(remote, ['config', 'uploadpack.allowFilter', 'true'])
    git(remote, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    const work = scratch('dakar-rounds-work-')
    const clone = ensureClone('example/widget', work, `file://${remotes}`)
    return { clone, remote }
  }

  /** Point the clone at a remote that does not exist. */
  function dropRemote(clone) {
    git(clone, ['remote', 'set-url', 'origin', join(tmpdir(), 'dakar-no-such-remote')])
  }

  test('ensureClone makes a clone that holds commits but not file contents', () => {
    const { clone, head } = bloblessClone()

    assert.equal(git(clone, ['config', 'remote.origin.partialclonefilter']), 'blob:none')
    assert.equal(hasCommit(clone, head), true)
    assert.equal(git(clone, ['rev-list', '--objects', '--missing=print', '--filter=object:type=blob', head]).includes('?'), true)
  })

  test('describeDiff does not reach for the remote: unprepared it fails even though the remote is up', () => {
    const { clone, base, head } = bloblessClone()

    assert.throws(() => describeDiff(clone, base, head), /git diff .* failed/u)
  })

  test('the protocol guard alone refuses the lazy fetch a diff would make', () => {
    // Stands in for a Git release whose diff prefetch ignores GIT_NO_LAZY_FETCH.
    const { clone, base, head } = bloblessClone()
    const { GIT_NO_LAZY_FETCH: _ignored, ...protocolOnly } = offlineEnvironment()

    const result = spawnSync('git', ['diff', '--shortstat', base, head], {
      cwd: clone,
      encoding: 'utf8',
      env: protocolOnly,
    })

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /not allowed/u)
  })

  test('fetchDiffBlobs prepares the blobs, after which describeDiff answers with the remote gone', () => {
    const { clone, base, head } = bloblessClone()

    fetchDiffBlobs(clone, base, head)
    dropRemote(clone)

    const diff = describeDiff(clone, base, head)
    assert.deepEqual(diff.paths, ['.github/workflows/ci.yml', 'README.md', 'src/lib.rs'].toSorted())
    assert.match(diff.shortstat, /3 files changed, 6 insertions/u)
    assert.doesNotThrow(() => fetchDiffBlobs(clone, base, head))
  })

  test('triggeringWorkflows does not reach for the remote: unprepared it fails even though the remote is up', () => {
    const { clone } = bloblessClone()
    const tip = refreshDefaultBranch(clone)

    assert.throws(() => triggeringWorkflows(clone, 'dakar-eval/pr-1-head', tip), /git show .* failed/u)
  })

  test('fetchWorkflowBlobs prepares the workflows, after which triggeringWorkflows answers with the remote gone', () => {
    const { clone, head } = bloblessClone()
    const tip = refreshDefaultBranch(clone)

    fetchWorkflowBlobs(clone, [tip, head])
    dropRemote(clone)

    assert.deepEqual(triggeringWorkflows(clone, 'dakar-eval/pr-1-head', tip), [
      '.github/workflows/ci.yml: push tags filter selects dakar-eval/pr-1-head',
    ])
  })

  test('fetchDiffBlobs reads each change as a metadata and path pair, whatever the path starts with', () => {
    const source = initRepository()
    commit(source, 'README.md', 'one\n')
    commit(source, 'gone.md', 'bye\n')
    const base = commit(source, 'keep.md', 'keep\n')
    git(source, ['rm', '--quiet', 'gone.md'])
    commit(source, ':notes.md', 'colon\n')
    git(source, ['update-index', '--add', '--cacheinfo', `160000,${base},vendor`])
    git(source, ['commit', '--quiet', '-m', 'add a submodule'])
    const head = git(source, ['rev-parse', 'HEAD'])
    const { clone } = cloneOf(source)

    fetchDiffBlobs(clone, base, head)
    dropRemote(clone)

    assert.deepEqual(describeDiff(clone, base, head).paths, [':notes.md', 'gone.md', 'vendor'])
  })

  test('fetchDiffBlobs throws with the fetch diagnostic when the remote is unreachable', () => {
    const { clone, base, head } = bloblessClone()
    dropRemote(clone)

    assert.throws(() => fetchDiffBlobs(clone, base, head), /git fetch --quiet failed/u)
  })
})
