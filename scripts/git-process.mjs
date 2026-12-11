/**
 * Run `git` against one named repository, whatever the caller's environment.
 *
 * Git's `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and related variables
 * override the working directory, so a harvester started from inside a hook or
 * another repository's command would read the wrong repository. Every Git
 * process the round harvester and its tests start goes through this module,
 * which removes those variables first and throws a diagnostic naming the
 * command when Git fails, so a failure can never pass for an empty result.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'

/**
 * Variables that move Git off the repository the working directory names,
 * as listed by `git rev-parse --local-env-vars`, plus the ones that redirect
 * object storage, namespaces and discovery.
 */
const REPOSITORY_VARIABLES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_QUARANTINE_PATH',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]

/**
 * Copy an environment without the variables that select a repository.
 *
 * @param {NodeJS.ProcessEnv} [environment] - the environment to copy.
 * @returns {NodeJS.ProcessEnv} the copy, safe to give a Git child process.
 */
export function gitEnvironment(environment = process.env) {
  const copy = { ...environment }
  for (const name of REPOSITORY_VARIABLES) {
    delete copy[name]
  }
  // Git's per-key configuration variables are numbered, so drop them by pattern.
  for (const name of Object.keys(copy)) {
    if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/u.test(name)) {
      delete copy[name]
    }
  }
  return copy
}

/**
 * Describe a Git command for an error message.
 *
 * @param {string[]} args - Git arguments.
 * @returns {string} for example `git fetch --quiet`.
 */
function describe(args) {
  return `git ${args.slice(0, 2).join(' ')}`
}

/**
 * @typedef {object} GitResult What a finished Git process reported.
 * @property {number} status The exit status.
 * @property {string} stdout Standard output, untrimmed.
 * @property {string} stderr Standard error, untrimmed.
 */

/**
 * @typedef {object} GitOptions How a Git process runs.
 * @property {boolean} [offline] When true, a partial clone may not fetch a
 *   missing object from its remote, so Git fails instead of contacting the
 *   network. See {@link offlineEnvironment}.
 */

/**
 * Copy an environment for a Git process that must not reach any remote.
 *
 * Two guards apply. `GIT_NO_LAZY_FETCH` stops a partial clone from fetching a
 * missing object on demand. Some Git releases still prefetch the blobs a diff
 * needs through a path that ignores it, so `GIT_ALLOW_PROTOCOL` is also set to
 * a protocol no transport implements. Every fetch Git attempts, including the
 * one a lazy fetch spawns, is then refused, and the command fails closed.
 *
 * @param {NodeJS.ProcessEnv} [environment] - the environment to copy.
 * @returns {NodeJS.ProcessEnv} the copy, safe for a local-only Git query.
 */
export function offlineEnvironment(environment = process.env) {
  return { ...gitEnvironment(environment), GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none' }
}

/**
 * Run Git and return its exit status and output, whatever the status.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @param {GitOptions} [options] - how to run Git.
 * @returns {GitResult} the result.
 * @throws {Error} when Git could not be started.
 */
export function spawnGit(cwd, args, options = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: options.offline ? offlineEnvironment() : gitEnvironment(),
    maxBuffer: 256 * 1024 * 1024,
  })
  if (result.error) {
    throw new Error(`${describe(args)} could not start: ${result.error.message}`)
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

/**
 * Turn a failed Git result into an error carrying Git's diagnostic.
 *
 * @param {string[]} args - Git arguments.
 * @param {GitResult} result - the failed result.
 * @returns {Error} the error to throw.
 */
export function gitFailure(args, result) {
  return new Error(`${describe(args)} failed (exit ${result.status}): ${result.stderr.trim()}`)
}

/**
 * Run Git and return its standard output exactly as written.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @param {GitOptions} [options] - how to run Git.
 * @returns {string} untrimmed standard output.
 * @throws {Error} when Git fails to start or exits non-zero.
 */
export function gitRaw(cwd, args, options) {
  const result = spawnGit(cwd, args, options)
  if (result.status !== 0) {
    throw gitFailure(args, result)
  }
  return result.stdout
}

/**
 * Run Git and return its trimmed standard output.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @param {GitOptions} [options] - how to run Git.
 * @returns {string} trimmed standard output.
 * @throws {Error} when Git fails to start or exits non-zero.
 */
export function git(cwd, args, options) {
  return gitRaw(cwd, args, options).trim()
}

/**
 * Run a Git command that answers yes with status 0 and no with status 1.
 *
 * @param {string} cwd - the repository directory.
 * @param {string[]} args - Git arguments.
 * @param {GitOptions} [options] - how to run Git.
 * @returns {boolean} whether Git answered yes.
 * @throws {Error} when Git fails to start or exits with any other status, so
 *   a broken repository is never read as a "no".
 */
export function gitAnswers(cwd, args, options) {
  const result = spawnGit(cwd, args, options)
  if (result.status === 0 || result.status === 1) {
    return result.status === 0
  }
  throw gitFailure(args, result)
}
