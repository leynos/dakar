/**
 * Resolve the Node executable that tests use to launch Dakar's own programs.
 *
 * The suite runs under `bun test`, where `process.execPath` is Bun. The CLI,
 * repository scripts, and Node-based tools ship for Node
 * (`#!/usr/bin/env node`), so child processes must start under Node for the
 * tests to exercise the supported runtime. Set `DAKAR_TEST_NODE` to pin a
 * specific Node binary; otherwise the first executable `node` on `PATH` is
 * used.
 *
 * @module
 */

import { accessSync, constants } from 'node:fs'
import path from 'node:path'

/**
 * Return true when `candidate` is an executable file.
 *
 * @param {string} candidate - Absolute path to test.
 * @returns {boolean} whether the path can be executed.
 */
function isExecutable(candidate) {
  try {
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Find the Node executable for child processes, failing clearly when absent.
 *
 * @returns {string} absolute path of the Node executable.
 */
function resolveNodeBinary() {
  const pinned = process.env.DAKAR_TEST_NODE
  if (pinned) return pinned
  if (process.release?.name === 'node' && !process.versions.bun) return process.execPath
  const found = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean)
    // Resolve relative entries against this process's working directory now:
    // child processes may run from a temporary directory, where a relative
    // candidate no longer exists.
    .map((directory) => path.resolve(directory, 'node'))
    .find((candidate) => isExecutable(candidate))
  if (!found) {
    throw new Error('Node is required to run Dakar child processes in tests; install node or set DAKAR_TEST_NODE')
  }
  return found
}

/** Absolute path of the Node executable that tests use for child processes. */
export const NODE_BIN = resolveNodeBinary()
