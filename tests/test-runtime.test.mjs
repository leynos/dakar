/**
 * Guard the repository's test-runner contract.
 *
 * Tests run with `bun test` and use the `bun:test` API. Child processes that
 * exercise Dakar's own programs run under Node, the runtime those programs
 * ship for, through `tests/helpers/node-runtime.mjs`.
 *
 * @module
 */

import { describe, expect, onTestFinished, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NODE_BIN } from './helpers/node-runtime.mjs'

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const testsRoot = path.join(repoRoot, 'tests')
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
const TEST_TIMEOUT_FLAG = '--timeout=120000'

/**
 * List the JavaScript modules under `tests/`, recursively.
 *
 * @param {string} directory - Directory to scan.
 * @returns {string[]} absolute module paths.
 */
function testModules(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return testModules(entryPath)
    return entry.name.endsWith('.mjs') ? [entryPath] : []
  })
}

const modules = testModules(testsRoot)

describe('package scripts run the suite with bun test', () => {
  for (const name of ['test', 'test:state', 'test:cli']) {
    test(name, () => {
      const script = packageJson.scripts[name]
      expect(script).toStartWith('bun test ')
      // Bun ignores a bunfig timeout, so the explicit flag is what lifts the
      // bundle, installer, and telemetry tests above Bun's 5 s default.
      expect(script).toContain(TEST_TIMEOUT_FLAG)
    })
  }
})

test('no test module uses the node:test runner API', () => {
  const offenders = modules.filter((file) => /from ['"]node:test['"]/u.test(readFileSync(file, 'utf8')))
  expect(offenders.map((file) => path.relative(repoRoot, file))).toEqual([])
})

test('no test module launches child processes with process.execPath', () => {
  // The launcher helper may consult the current executable, but only to
  // detect that it already runs under Node; this guard names the property.
  const exempt = new Set([path.join(testsRoot, 'helpers', 'node-runtime.mjs'), fileURLToPath(import.meta.url)])
  const offenders = modules.filter(
    (file) => !exempt.has(file) && readFileSync(file, 'utf8').includes('process.execPath'),
  )
  expect(offenders.map((file) => path.relative(repoRoot, file))).toEqual([])
})

test('NODE_BIN resolves a Node executable rather than Bun', () => {
  const result = spawnSync(NODE_BIN, ['-p', 'process.release.name + " " + Boolean(process.versions.bun)'], {
    encoding: 'utf8',
  })
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('node false')
})

test('NODE_BIN from a relative PATH entry works from another working directory', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dakar-node-bin-'))
  const binDirectory = path.join(root, 'tools', 'bin')
  const otherDirectory = path.join(root, 'elsewhere')
  mkdirSync(binDirectory, { recursive: true })
  mkdirSync(otherDirectory, { recursive: true })
  const fakeNode = path.join(binDirectory, 'node')
  writeFileSync(fakeNode, '#!/bin/sh\nprintf fake-node\n')
  chmodSync(fakeNode, 0o755)
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))

  const helperUrl = pathToFileURL(path.join(testsRoot, 'helpers', 'node-runtime.mjs')).href
  const probe = spawnSync(
    process.execPath,
    ['-e', `const { NODE_BIN } = await import(${JSON.stringify(helperUrl)}); process.stdout.write(NODE_BIN)`],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PATH: path.join('tools', 'bin'), DAKAR_TEST_NODE: '' },
    },
  )
  expect(probe.status).toBe(0)
  const resolved = probe.stdout.trim()
  expect(path.isAbsolute(resolved)).toBe(true)
  expect(resolved).toBe(fakeNode)

  const run = spawnSync(resolved, [], { cwd: otherDirectory, encoding: 'utf8' })
  expect(run.status).toBe(0)
  expect(run.stdout).toBe('fake-node')
})
