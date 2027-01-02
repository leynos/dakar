/**
 * Verifies the lifetime of the per-run temporary directory.
 *
 * @module
 */

import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

import { spawnCli, setUpRecordRepo, writePreparedEchoOdw } from './cli-test-support.mjs'

/** Create a fixture repository and a private TMPDIR for one CLI run. */
function setUpRun() {
  const repo = setUpRecordRepo()
  onTestFinished(() => rmSync(repo.tempRoot, { recursive: true, force: true }))
  const fakeOdw = join(repo.tempRoot, 'odw.mjs')
  const args = ['--repo-root', repo.targetRepo, '--base', repo.base, '--state-root', join(repo.tempRoot, 'state'),
    '--odw-bin', fakeOdw, '--runs-root', join(repo.tempRoot, 'runs')]
  return { ...repo, fakeOdw, args }
}

/** List the run directories left in a temporary directory. */
const runDirectories = (root) => readdirSync(root).filter((name) => name.startsWith('dakar-run-'))

test('a completed run shares one private directory and removes it', () => {
  const { tempRoot, fakeOdw, args } = setUpRun()
  const capture = join(tempRoot, 'capture.json')
  writePreparedEchoOdw(fakeOdw, {
    bodyPrefix: `const { statSync, writeFileSync } = await import('node:fs')
const { dirname } = await import('node:path')
const config = values[values.indexOf('--config') + 1]
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ config: dirname(config),
  log: dirname(process.env.DAKAR_USAGE_LOG), mode: statSync(dirname(config)).mode & 0o777 }))
appendFileSync(process.env.DAKAR_USAGE_LOG, '{"usage":{"input":1}}\\n')`,
  })
  const completed = spawnCli(args, { TMPDIR: tempRoot })
  assert.equal(completed.status, 0, completed.stderr)
  const seen = JSON.parse(readFileSync(capture, 'utf8'))
  assert.equal(seen.config, seen.log, 'the config and the usage log share a directory')
  assert.equal(seen.mode, 0o700, 'only this user can read the directory')
  assert.equal(existsSync(seen.config), false, 'the directory is removed after the run')
})

test('a failed result fetch keeps the directory for a late usage append', () => {
  const { tempRoot, fakeOdw, args } = setUpRun()
  const capture = join(tempRoot, 'usage-log-path')
  writeFileSync(fakeOdw, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const mode = process.argv[2]
if (mode === 'run') process.stdout.write('started run 20260719-000000-fedcba\\n')
if (mode === 'result') {
  writeFileSync(${JSON.stringify(capture)}, process.env.DAKAR_USAGE_LOG)
  process.stdout.write('not json')
}
`)
  chmodSync(fakeOdw, 0o755)
  const completed = spawnCli([...args, '--telemetry', '--timeout', '1'], { TMPDIR: tempRoot })
  assert.equal(completed.status, 1, completed.stderr)
  const directory = dirname(readFileSync(capture, 'utf8'))
  assert.equal(existsSync(directory), true, 'a run that may still be active keeps its directory')
  assert.deepEqual(readdirSync(directory), [], 'the derived config is still removed')
  appendFileSync(join(directory, 'usage.jsonl'), '{}\n')
  assert.equal(readFileSync(join(directory, 'usage.jsonl'), 'utf8'), '{}\n', 'a late usage line is kept')
})

test('a failed config write leaves no run directory', () => {
  const { tempRoot, fakeOdw, args } = setUpRun()
  writePreparedEchoOdw(fakeOdw)
  const preload = join(tempRoot, 'config-write-failure.cjs')
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const originalWrite = fs.writeFileSync
fs.writeFileSync = function (path, ...rest) {
  if (String(path).endsWith('odw-config.json')) {
    originalWrite(path, 'partial')
    throw new Error('fixture write denied')
  }
  return originalWrite(path, ...rest)
}
syncBuiltinESMExports()
`)
  const completed = spawnCli(args, { TMPDIR: tempRoot, NODE_OPTIONS: `--require=${preload}` })
  assert.notEqual(completed.status, 0, 'a failed config write must fail the CLI')
  assert.deepEqual(runDirectories(tempRoot), [], 'the partial config and its directory are removed')
})

/** Write a preload that makes one `node:fs` call fail for the run directory. */
function failingPreload(tempRoot, method) {
  const preload = join(tempRoot, `${method}-failure.cjs`)
  writeFileSync(preload, `const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const original = fs.${method}
fs.${method} = function (path, ...rest) {
  if (String(path).includes('dakar-run-')) throw new Error('fixture ${method} denied')
  return original(path, ...rest)
}
syncBuiltinESMExports()
`)
  return preload
}

test('a directory that cannot be removed does not fail the run', () => {
  const { tempRoot, fakeOdw, args } = setUpRun()
  writePreparedEchoOdw(fakeOdw)
  const completed = spawnCli(args, { TMPDIR: tempRoot, NODE_OPTIONS: `--require=${failingPreload(tempRoot, 'rmdirSync')}` })
  assert.equal(completed.status, 0, completed.stderr)
  assert.equal(existsSync(JSON.parse(completed.stdout).stateFile), true, 'the review is still recorded')
  assert.equal(runDirectories(tempRoot).length, 1, 'the empty directory is left behind')
})

test('a run directory that cannot be created fails the run', () => {
  const { tempRoot, fakeOdw, args } = setUpRun()
  writePreparedEchoOdw(fakeOdw)
  const completed = spawnCli(args, { TMPDIR: tempRoot, NODE_OPTIONS: `--require=${failingPreload(tempRoot, 'mkdtempSync')}` })
  assert.notEqual(completed.status, 0, 'the CLI must not fall back to a shared path')
  assert.match(completed.stderr, /fixture mkdtempSync denied/u)
})
