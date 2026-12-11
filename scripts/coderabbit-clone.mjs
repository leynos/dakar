/**
 * Read a repository's history and workflows through a local blobless clone.
 *
 * This is the harvester's Git adapter. It keeps the network visible: only
 * `ensureClone`, `fetchCommits` and `refreshDefaultBranch` contact the remote,
 * and each says so in its name or description. `commitsAfter`, `describeDiff`
 * and `triggeringWorkflows` read what the clone already holds, so a caller can
 * fetch once, deliberately, and then ask questions that cannot silently reach
 * out. Every Git process starts through `scripts/git-process.mjs`, which
 * isolates it from the caller's repository environment and throws with Git's
 * diagnostic when a command fails.
 *
 * @module
 */

import { existsSync, mkdirSync } from 'node:fs'
import nodePath from 'node:path'
import { load as loadYaml } from 'js-yaml'

import { git, gitAnswers, gitRaw } from './git-process.mjs'
import { tagTriggerReasons } from './tag-policy.mjs'

/** Where `refreshDefaultBranch` keeps the remote's current default branch. */
export const DEFAULT_BRANCH_REF = 'refs/dakar-eval/default-branch'

/**
 * Create, or reuse, a blobless bare clone of a repository.
 *
 * Contacts the remote only when the clone does not exist yet.
 *
 * @param {string} repo - `owner/name`.
 * @param {string} workDir - the directory holding clones.
 * @returns {string} the clone's path.
 * @throws {Error} when the clone fails.
 */
export function ensureClone(repo, workDir) {
  const cloneDir = nodePath.join(workDir, repo.replace('/', '__'))
  if (!existsSync(cloneDir)) {
    mkdirSync(workDir, { recursive: true })
    git(workDir, ['clone', '--quiet', '--bare', '--filter=blob:none', `https://github.com/${repo}.git`, cloneDir])
  }
  return cloneDir
}

/**
 * Report whether a commit object is present in a clone.
 *
 * @param {string} cloneDir - the clone.
 * @param {string} sha - the commit identifier.
 * @returns {boolean} whether the commit exists locally.
 * @throws {Error} when Git cannot answer, for example because the directory is
 *   not a repository; only a confirmed missing object reads as `false`.
 */
export function hasCommit(cloneDir, sha) {
  return gitAnswers(cloneDir, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])
}

/**
 * Fetch from the remote any of the given commits the clone lacks.
 *
 * This is the network step: nothing else in this module fetches commits.
 *
 * @param {string} cloneDir - the clone.
 * @param {string[]} commits - full commit identifiers.
 * @throws {Error} when the fetch fails or a commit is still missing.
 */
export function fetchCommits(cloneDir, commits) {
  const missing = commits.filter((sha) => !hasCommit(cloneDir, sha))
  if (missing.length === 0) {
    return
  }
  git(cloneDir, ['fetch', '--quiet', 'origin', ...missing])
  const absent = missing.filter((sha) => !hasCommit(cloneDir, sha))
  if (absent.length > 0) {
    throw new Error(`commits not available from the repository after fetching: ${absent.join(', ')}`)
  }
}

/**
 * Fetch the remote's current default branch into a ref of its own.
 *
 * A cached clone's `HEAD` can predate a workflow added since, so the tag
 * safeguard reads this ref instead. This contacts the remote.
 *
 * @param {string} cloneDir - the clone.
 * @returns {string} the ref now holding the default branch's tip.
 * @throws {Error} when the fetch fails, so a stale snapshot is never used.
 */
export function refreshDefaultBranch(cloneDir) {
  git(cloneDir, ['fetch', '--quiet', 'origin', `+HEAD:${DEFAULT_BRANCH_REF}`])
  return DEFAULT_BRANCH_REF
}

/**
 * List the commits reachable from the given tips that the head does not contain.
 *
 * Every commit between a tip and the head is returned, not only the tips, so
 * a summary that names an intermediate commit is still recognised as later. A
 * tip the clone does not hold cannot be an ancestor of the head, so it is kept.
 * Commits reachable from `excluded` are left out: a tip that merged the target
 * branch back in would otherwise bring that branch's own history, including
 * the base commit every start marker names. This reads the clone only; call
 * `fetchCommits` first for the head, the tips and the excluded commits.
 *
 * @param {string} cloneDir - a clone holding the head.
 * @param {string} head - the round's head.
 * @param {string[]} tips - commits that may have been pushed after the head.
 * @param {string[]} [excluded] - commits whose history is not the round's own,
 *   such as the base CodeRabbit recorded.
 * @returns {string[]} the commits pushed after the head.
 * @throws {Error} when Git cannot walk the history, for example because the
 *   head is missing, rather than treating the failure as evidence of a later
 *   commit.
 */
export function commitsAfter(cloneDir, head, tips, excluded = []) {
  const present = tips.filter((oid) => hasCommit(cloneDir, oid))
  const absent = tips.filter((oid) => !present.includes(oid))
  const barred = [head, ...excluded.filter((oid) => hasCommit(cloneDir, oid))]
  const walked =
    present.length === 0 ? [] : gitRaw(cloneDir, ['rev-list', ...present, '--not', ...barred]).split('\n').filter(Boolean)
  return [...new Set([...walked, ...absent])]
}

/**
 * Describe the reviewed diff of a round from commits the clone already holds.
 *
 * The base is the merge base of the head and the commit CodeRabbit recorded:
 * when the target branch had moved, CodeRabbit records its tip, while a
 * three-dot diff reviews from the merge base. Paths are read NUL-delimited so
 * unusual file names survive intact.
 *
 * @param {string} cloneDir - a clone holding both commits.
 * @param {string} recordedBase - the base CodeRabbit recorded.
 * @param {string} head - the reviewed head.
 * @returns {import('./coderabbit-rounds.mjs').RoundDiff} the diff.
 * @throws {Error} when Git cannot read either commit.
 */
export function describeDiff(cloneDir, recordedBase, head) {
  const base = git(cloneDir, ['merge-base', recordedBase, head])
  const paths = gitRaw(cloneDir, ['diff', '-z', '--name-only', base, head]).split('\0').filter(Boolean)
  const shortstat = git(cloneDir, ['diff', '--shortstat', base, head])
  return { base, paths, shortstat }
}

/**
 * Find the workflows in a tree that creating a tag would trigger.
 *
 * @param {string} cloneDir - a clone holding the tree.
 * @param {string} tag - the tag name, without `refs/tags/`.
 * @param {string} revision - the ref or commit whose tree to read.
 * @returns {string[]} one line per triggering workflow and reason.
 * @throws {Error} when the workflows cannot be listed or read, so that a
 *   failed listing never passes for "no triggering workflows".
 */
export function triggeringWorkflows(cloneDir, tag, revision) {
  const listing = gitRaw(cloneDir, ['ls-tree', '--name-only', '-z', revision, '.github/workflows/'])
  const files = listing.split('\0').filter((file) => /\.ya?ml$/u.test(file))
  return files.flatMap((file) => {
    const workflow = loadYaml(git(cloneDir, ['show', `${revision}:${file}`])) ?? {}
    return tagTriggerReasons(workflow, tag).map((reason) => `${file}: ${reason}`)
  })
}
