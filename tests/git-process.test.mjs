/**
 * Pin the helper through which every harvester Git process starts.
 *
 * The cases cover removing repository-selecting variables from the child
 * environment, keeping the rest, returning output untrimmed on request, and
 * telling Git's yes and no answers from a failure.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'

import { git, gitAnswers, gitEnvironment, gitRaw } from '../scripts/git-process.mjs'

/** Make an empty directory that is removed when the test finishes. */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'dakar-git-process-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('gitEnvironment', () => {
  test('removes every variable that selects a repository and keeps the rest', () => {
    const selecting = [
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_COMMON_DIR',
      'GIT_NAMESPACE',
      'GIT_CEILING_DIRECTORIES',
      'GIT_PREFIX',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
    ]
    const environment = { PATH: '/bin', HOME: '/home/x', ...Object.fromEntries(selecting.map((name) => [name, 'x'])) }

    assert.deepEqual(gitEnvironment(environment), { PATH: '/bin', HOME: '/home/x' })
  })
})

describe('running Git', () => {
  test('uses the working directory even when the caller names another repository', () => {
    const decoy = scratch()
    const target = scratch()
    git(decoy, ['init', '--quiet', '-b', 'decoy'])
    git(target, ['init', '--quiet', '-b', 'target'])
    const previous = process.env.GIT_DIR
    process.env.GIT_DIR = join(decoy, '.git')
    onTestFinished(() => {
      if (previous === undefined) {
        delete process.env.GIT_DIR
      } else {
        process.env.GIT_DIR = previous
      }
    })

    assert.equal(git(target, ['symbolic-ref', '--short', 'HEAD']), 'target')
  })

  test('gitRaw keeps whitespace that git trims', () => {
    const repo = scratch()
    git(repo, ['init', '--quiet'])

    assert.equal(gitRaw(repo, ['rev-parse', '--is-bare-repository']), 'false\n')
    assert.equal(git(repo, ['rev-parse', '--is-bare-repository']), 'false')
  })

  test('gitAnswers reads status 0 and 1 as answers and anything else as a failure', () => {
    const repo = scratch()
    git(repo, ['init', '--quiet'])

    assert.equal(gitAnswers(repo, ['rev-parse', '--is-inside-work-tree']), true)
    assert.equal(gitAnswers(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/absent']), false)
    assert.throws(() => gitAnswers(scratch(), ['rev-parse', '--verify', '--quiet', 'HEAD']), /git rev-parse --verify failed \(exit 128\)/u)
  })
})
