#!/usr/bin/env node
/**
 * Resolve Dakar's CodeRabbit-compatible review configuration.
 *
 * The helper is shared by the installable CLI and the ODW workflow. It keeps
 * configuration precedence deterministic and reports the paths considered so a
 * review result can explain which policy file shaped the run.
 *
 * @module
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readReviewPolicy } from './review-policy.mjs'

const DEFAULT_REPO_CONFIGS = ['.coderabbit.yaml', '.coderabbit.yml', 'coderabbit.yaml', 'coderabbit.yml']
/**
 * Serialise a value as two-space-indented JSON.
 *
 * @param {unknown} value - value to serialise.
 * @returns {string} the indented JSON text.
 */
const jsonIndent = (value) => JSON.stringify(value, (_key, nested) => nested, 2)

/**
 * Attaches the parsed policy, and any policy warnings, to a successful
 * path-resolution result.
 */
function withPolicy(result) {
  try {
    const { policy, warnings } = readReviewPolicy(readFileSync(result.config, 'utf8'), { configPath: result.config })
    return { ...result, policy, warnings }
  } catch (error) {
    return { ...result, ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * @typedef {object} ReviewConfigResolution Outcome of a review-configuration
 * search, retaining the full search trail so the workflow output stays
 * auditable.
 * @property {boolean} ok Whether a configuration file was found.
 * @property {string} config Path of the resolved configuration file, or the path that was attempted when `ok` is false.
 * @property {string} source Search stage that supplied the file: one of `explicit`, `repository`, `user`, or `example`.
 * @property {string[]} checked Every path probed, in search order, including the winner.
 * @property {object} [policy] Normalized review policy parsed from the resolved config; present only when `ok` is true.
 * @property {string[]} [warnings] Non-fatal policy advice for the operator, such as use of a deprecated location; present only when `ok` is true.
 * @property {string} [error] Reason the search failed; present only when `ok` is false.
 */
/**
 * Resolve the CodeRabbit-compatible review config path, trying sources in priority order.
 *
 * Searches, in order: explicit `--config` argument, well-known repository filenames,
 * the user's XDG config directory, then the bundled example. Returns a result
 * object that records every path checked so the workflow output is auditable.
 *
 * @param {object} [opts] - options bag.
 * @param {string} [opts.repoRoot] - repository root to search (default: `process.cwd()`).
 * @param {string} [opts.config] - explicit config path supplied by the caller.
 * @param {string} [opts.packageRoot] - Dakar package root for the bundled example fallback.
 * @param {object} [opts.env] - environment variable map (default: `process.env`).
 * @returns {ReviewConfigResolution} resolution result with normalized policy on success.
 */
export function resolveReviewConfig({
  repoRoot = process.cwd(),
  config,
  packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  env = process.env,
} = {}) {
  const resolvedRepoRoot = path.resolve(repoRoot)
  const checked = []

  if (config) {
    const explicit = path.isAbsolute(config) ? config : path.resolve(resolvedRepoRoot, config)
    checked.push(explicit)
    if (existsSync(explicit)) {
      return withPolicy({ ok: true, config: explicit, source: 'explicit', checked })
    }
    return {
      ok: false,
      config: explicit,
      source: 'explicit',
      checked,
      error: `explicit config does not exist: ${explicit}`,
    }
  }

  for (const candidate of DEFAULT_REPO_CONFIGS) {
    const configPath = path.join(resolvedRepoRoot, candidate)
    checked.push(configPath)
    if (existsSync(configPath)) {
      return withPolicy({ ok: true, config: configPath, source: 'repository', checked })
    }
  }

  const userConfig = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), 'dakar', 'config.yaml')
  checked.push(userConfig)
  if (existsSync(userConfig)) {
    return withPolicy({ ok: true, config: userConfig, source: 'user', checked })
  }

  const bundledExample = path.join(path.resolve(packageRoot), 'examples', 'df12-code-review.yaml')
  checked.push(bundledExample)
  if (existsSync(bundledExample)) {
    return withPolicy({ ok: true, config: bundledExample, source: 'example', checked })
  }
  return {
    ok: false,
    config: bundledExample,
    source: 'example',
    checked,
    error: `bundled example config does not exist: ${bundledExample}`,
  }
}

/**
 * Parse key-value `--flag value` pairs from an argument vector.
 *
 * Kebab-case flag names are converted to camelCase keys in the returned object.
 *
 * @param {string[]} argv - argument tokens to parse.
 * @returns {object} map of camelCase option names to their string values.
 */
function parseArgs(argv) {
  const parsed = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      throw new Error(`unexpected positional argument: ${token}`)
    }
    const key = token.slice(2)
    const value = argv[++index]
    if (!value || value.startsWith('--')) {
      throw new Error(`--${key} requires a value`)
    }
    parsed[key.replaceAll(/-([a-z])/gu, (_match, letter) => letter.toUpperCase())] = value
  }
  return parsed
}

/**
 * CLI entry point: run the `resolve` sub-command and print the JSON result.
 *
 * @param {string[]} argv - argument tokens starting with the sub-command name.
 */
function run(argv) {
  const [command, ...rest] = argv
  if (command !== 'resolve') {
    throw new Error('usage: review-config.mjs resolve --repo-root <path> [--config <path>] [--package-root <path>]')
  }
  const options = parseArgs(rest)
  const result = resolveReviewConfig(options)
  process.stdout.write(`${jsonIndent(result)}\n`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${jsonIndent({ ok: false, error: error.message })}\n`)
    process.exitCode = 1
  }
}
