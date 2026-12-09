/**
 * Verifies CLI preparation and trusted gates.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, onTestFinished, test } from 'bun:test'
import { NODE_BIN } from './helpers/node-runtime.mjs'
import assert from 'node:assert/strict'

import { repoRoot, cliPath, runCli, spawnCli, spawnCliSync as spawnSync, setUpRecordRepo, writePreparedEchoOdw } from './cli-test-support.mjs'
import { getTestedExample, loadTestedExamples } from '../scripts/tested-examples.mjs'

test('CLI skips the review without invoking ODW when nothing is unreviewed', () => {
  const examples = loadTestedExamples()
  const tempRoot = mkdtempSync(join(tmpdir(), 'dakar-cli-skip-'))
  const targetRepo = join(tempRoot, 'repo')
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-empty-xdg-config-'))
  mkdirSync(targetRepo, { recursive: true })
  execFileSync('git', ['-C', targetRepo, 'init', '-b', 'main'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.name', 'Dakar test'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.email', 'dakar@example.invalid'])
  execFileSync('git', ['-C', targetRepo, 'commit', '--allow-empty', '-m', 'initial'])
  const marker = join(tempRoot, 'odw-invoked')
  const fakeOdw = join(tempRoot, 'odw')
  const stateRoot = join(tempRoot, 'state')
  writeFileSync(fakeOdw, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
  chmodSync(fakeOdw, 0o755)

  const output = runCli(
    [
      '--repo-root', targetRepo,
      '--base', 'HEAD',
      '--head', 'HEAD',
      '--state-root', stateRoot,
      '--odw-bin', fakeOdw,
      '--runs-root', join(tempRoot, 'runs'),
    ],
    { env: { XDG_CONFIG_HOME: xdgConfig } },
  )
  const result = JSON.parse(output)
  const documentedSkip = JSON.parse(getTestedExample('users-guide-skipped-result', examples).code)

  assert.equal(result.ok, documentedSkip.ok)
  assert.equal(result.skipped, documentedSkip.skipped)
  assert.equal(result.reason, documentedSkip.reason)
  assert.ok(result.config.endsWith(documentedSkip.config.slice(3)))
  assert.ok(result.stateFile.endsWith(documentedSkip.stateFile.slice(3)))
  assert.equal(result.resolvedConfig, undefined)
  assert.equal(typeof result.headCommit, typeof documentedSkip.headCommit)
  assert.ok(result.headCommit.length > 0)
  assert.equal(result.recorded, undefined)
  assert.equal(existsSync(marker), false)
  // A skipped review records nothing: no reviews.toml under the trusted state root.
  assert.equal(existsSync(join(stateRoot, 'reviews.toml')), false)
})

test('the published branch-review command prepares the selected base', () => {
  const examples = loadTestedExamples()
  const { tempRoot, targetRepo, base } = setUpRecordRepo()
  onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }))
  const toolDirectory = join(tempRoot, 'bin')
  mkdirSync(toolDirectory)
  execFileSync('git', ['-C', targetRepo, 'update-ref', 'refs/remotes/origin/main', base])
  const cliShim = join(toolDirectory, 'dakar-review')
  writeFileSync(cliShim, `#!/bin/sh\nexec '${NODE_BIN}' '${cliPath}' "$@"\n`)
  chmodSync(cliShim, 0o755)
  writePreparedEchoOdw(join(toolDirectory, 'odw'), { captureArgs: true })

  const result = spawnSync('/bin/bash', ['-ec', getTestedExample('users-guide-review-branch', examples).code], {
    cwd: targetRepo,
    env: {
      ...process.env,
      PATH: `${toolDirectory}:${process.env.PATH}`,
      DAKAR_SKIP_CONTEXT_WARMUP: '1',
      XDG_CONFIG_HOME: join(tempRoot, 'config'),
      XDG_STATE_HOME: join(tempRoot, 'state'),
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(result.status, 0, result.stderr)
  const output = JSON.parse(result.stdout)

  assert.equal(output.reviewBase, base)
  assert.equal(output.commitCount, 1)
  assert.equal(output.receivedArgs.prepared.reviewBase, base)
})

test('CLI skip result honours --format markdown by emitting the JSON fallback', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dakar-cli-skip-md-'))
  const targetRepo = join(tempRoot, 'repo')
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-empty-xdg-config-'))
  mkdirSync(targetRepo, { recursive: true })
  execFileSync('git', ['-C', targetRepo, 'init', '-b', 'main'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.name', 'Dakar test'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.email', 'dakar@example.invalid'])
  execFileSync('git', ['-C', targetRepo, 'commit', '--allow-empty', '-m', 'initial'])
  const fakeOdw = join(tempRoot, 'odw')
  writeFileSync(fakeOdw, `#!/bin/sh\nexit 1\n`)
  chmodSync(fakeOdw, 0o755)

  // The skip result carries no reportMarkdown, so markdown must fall back to the
  // JSON serialization printWorkflowOutput emits; the output stays parseable.
  const output = runCli(
    [
      '--repo-root', targetRepo,
      '--base', 'HEAD',
      '--head', 'HEAD',
      '--state-root', join(tempRoot, 'state'),
      '--odw-bin', fakeOdw,
      '--runs-root', join(tempRoot, 'runs'),
      '--format', 'markdown',
    ],
    { env: { XDG_CONFIG_HOME: xdgConfig } },
  )
  const result = JSON.parse(output)

  assert.equal(result.ok, true)
  assert.equal(result.skipped, true)
  assert.match(result.reason, /No unreviewed commits/u)
})

test('CLI fails with a prepare envelope without invoking ODW when refs are invalid', () => {
  const examples = loadTestedExamples()
  const tempRoot = mkdtempSync(join(tmpdir(), 'dakar-cli-prepare-fail-'))
  const targetRepo = join(tempRoot, 'repo')
  const xdgConfig = mkdtempSync(join(tmpdir(), 'dakar-empty-xdg-config-'))
  mkdirSync(targetRepo, { recursive: true })
  execFileSync('git', ['-C', targetRepo, 'init', '-b', 'main'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.name', 'Dakar test'])
  execFileSync('git', ['-C', targetRepo, 'config', 'user.email', 'dakar@example.invalid'])
  execFileSync('git', ['-C', targetRepo, 'commit', '--allow-empty', '-m', 'initial'])
  const marker = join(tempRoot, 'odw-invoked')
  const fakeOdw = join(tempRoot, 'odw')
  writeFileSync(fakeOdw, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
  chmodSync(fakeOdw, 0o755)

  const result = spawnSync(
    NODE_BIN,
    [
      cliPath,
      '--repo-root', targetRepo,
      '--base', 'HEAD',
      '--head', 'definitely-missing-ref',
      '--state-root', join(tempRoot, 'state'),
      '--odw-bin', fakeOdw,
      '--runs-root', join(tempRoot, 'runs'),
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, XDG_CONFIG_HOME: xdgConfig },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  const documentedError = JSON.parse(getTestedExample('users-guide-cli-error', examples).code)
  const error = JSON.parse(result.stderr)
  assert.equal(typeof error.stage, typeof documentedError.stage)
  assert.equal(error.stage, 'prepare')
  assert.equal(error.ok, documentedError.ok)
  assert.equal(typeof error.error, typeof documentedError.error)
  assert.equal(existsSync(marker), false)
})

const BLOCKING_GATE_CHECK = `- mode: error
  name: Blocking fixture
  command: node -e "process.stderr.write('repair this'); process.exit(7)"`

/** Indents a YAML block by a fixed number of spaces. */
function indentYaml(block, spaces) {
  return block.replaceAll(/^/gmu, ' '.repeat(spaces))
}

for (const { location, yaml, warns } of [
  {
    location: 'CodeRabbit v2',
    yaml: `reviews:\n  pre_merge_checks:\n    custom_checks:\n${indentYaml(BLOCKING_GATE_CHECK, 6)}\n`,
    warns: false,
  },
  {
    location: 'legacy top-level',
    yaml: `pre_merge_checks:\n  custom_checks:\n${indentYaml(BLOCKING_GATE_CHECK, 4)}\n`,
    warns: true,
  },
]) test(`a blocking deterministic gate at the ${location} location returns SARIF without invoking ODW`, () => {
  const { tempRoot, targetRepo, base } = setUpRecordRepo()
  const config = join(tempRoot, 'gates.yaml')
  const marker = join(tempRoot, 'odw-invoked')
  const fakeOdw = join(tempRoot, 'odw')
  writeFileSync(config, yaml)
  writeFileSync(fakeOdw, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
  chmodSync(fakeOdw, 0o755)

  const completed = spawnSync(
    NODE_BIN,
    [
      cliPath,
      '--repo-root', targetRepo,
      '--base', base,
      '--config', config,
      '--state-root', join(tempRoot, 'state'),
      '--odw-bin', fakeOdw,
      '--runs-root', join(tempRoot, 'runs'),
    ],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const result = JSON.parse(completed.stdout)

  assert.equal(completed.status, 1)
  assert.equal(existsSync(marker), false)
  assert.equal(result.stage, 'deterministic-gates')
  assert.deepEqual(result.metrics.ledger, [])
  assert.equal(result.metrics.spentUsd, 0)
  assert.equal(result.metrics.reservedAuditUsd, 0)
  assert.equal(result.recordInput, undefined)
  assert.equal(result.sarif.version, '2.1.0')
  assert.match(result.reportMarkdown, /Blocking fixture/u)
  assert.equal(/dakar-review: warning: .*pre_merge_checks\.custom_checks is deprecated/u.test(completed.stderr), warns)
})

test('a repository configuration absent from the trusted base fails closed', () => {
  const { tempRoot, targetRepo, base } = setUpRecordRepo()
  const marker = join(tempRoot, 'odw-invoked')
  const fakeOdw = join(tempRoot, 'odw.mjs')
  writeFileSync(join(targetRepo, '.coderabbit.yaml'), `
pre_merge_checks:
  custom_checks:
    - mode: error
      name: Untrusted head command
      command: node -e "process.exit(9)"
`)
  execFileSync('git', ['-C', targetRepo, 'add', '.coderabbit.yaml'])
  execFileSync('git', ['-C', targetRepo, 'commit', '-m', 'untrusted config change'])
  writePreparedEchoOdw(fakeOdw, { bodyPrefix: `appendFileSync('${marker}', 'yes')` })

  const completed = spawnSync(
    NODE_BIN,
    [cliPath,
      '--repo-root', targetRepo,
      '--base', base,
      '--state-root', join(tempRoot, 'state'),
      '--odw-bin', fakeOdw,
      '--runs-root', join(tempRoot, 'runs'),
    ],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

  assert.equal(completed.status, 1)
  assert.equal(completed.stdout, '')
  assert.match(completed.stderr, /cannot read trusted review configuration/u)
  assert.match(completed.stderr, /\.coderabbit\.yaml/u)
  assert.equal(existsSync(marker), false, 'ODW must not run after a trusted-base lookup failure')
})

describe('repository-local gate policy executes the trusted base version for root, nested, and dot-prefixed names', () => {
  for (const name of ['gates.yaml', 'nested/gates.yaml', '..policy.yaml']) {
    test(name, () => {
      const { tempRoot, targetRepo } = setUpRecordRepo()
      onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }))
      const config = join(targetRepo, name)
      mkdirSync(join(config, '..'), { recursive: true })
      const baseMarker = join(tempRoot, 'base-gate-ran')
      const headMarker = join(tempRoot, 'head-gate-ran')
      const policy = (marker) => `pre_merge_checks:\n  custom_checks:\n    - mode: error\n      name: Trusted fixture\n      command: touch ${marker}\n`
      writeFileSync(config, policy(baseMarker))
      execFileSync('git', ['-C', targetRepo, 'add', name])
      execFileSync('git', ['-C', targetRepo, 'commit', '--amend', '--no-edit'])
      const trustedBase = execFileSync('git', ['-C', targetRepo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
      writeFileSync(config, policy(headMarker))
      execFileSync('git', ['-C', targetRepo, 'add', name])
      execFileSync('git', ['-C', targetRepo, 'commit', '-m', 'change gate policy at head'])
      const fakeOdw = join(tempRoot, 'odw.mjs')
      writePreparedEchoOdw(fakeOdw)

      const result = spawnCli(['--repo-root', targetRepo, '--base', trustedBase, '--config', config,
        '--state-root', join(tempRoot, 'state'), '--odw-bin', fakeOdw, '--runs-root', join(tempRoot, 'runs')])

      assert.equal(result.status, 0, result.stderr)
      assert.equal(JSON.parse(result.stdout).ok, true)
      assert.equal(existsSync(baseMarker), true, 'the trusted base gate runs')
      assert.equal(existsSync(headMarker), false, 'the changed head gate never runs')
    })
  }
})

test('an external sibling configuration stays disk-backed even when its directory shares the repository prefix', () => {
  const { tempRoot, targetRepo, base } = setUpRecordRepo()
  onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }))
  const sibling = `${targetRepo}-peer`
  mkdirSync(sibling)
  const marker = join(tempRoot, 'external-gate-ran')
  const config = join(sibling, 'gates.yaml')
  writeFileSync(config, `pre_merge_checks:\n  custom_checks:\n    - mode: error\n      name: External fixture\n      command: touch ${marker}\n`)
  const fakeOdw = join(tempRoot, 'odw.mjs')
  writePreparedEchoOdw(fakeOdw)

  const result = spawnCli(['--repo-root', targetRepo, '--base', base, '--config', config,
    '--state-root', join(tempRoot, 'state'), '--odw-bin', fakeOdw, '--runs-root', join(tempRoot, 'runs')])

  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).ok, true)
  assert.equal(existsSync(marker), true, 'the sibling configuration is read from disk')
})

test('a recordWithheld result stays successful and records nothing', () => {
  const { tempRoot, targetRepo, base } = setUpRecordRepo()
  const stateRoot = join(tempRoot, 'trusted-state')
  const fakeOdw = join(tempRoot, 'odw.mjs')
  // Partial planned coverage legitimately withholds recordInput; the CLI must
  // pass the result through unrecorded without flipping it to a record error.
  writeFileSync(
    fakeOdw,
    `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ ok: true, verdict: 'pass', findings: [], reportMarkdown: 'x', metrics: {},
  recordWithheld: { reason: 'planned finder coverage was incomplete', truncatedFileCount: 2, admissionRefusalCount: 0, lunaDowngradeCount: 0 } }))
`,
  )
  chmodSync(fakeOdw, 0o755)

  const result = spawnSync(
    NODE_BIN,
    [cliPath, '--repo-root', targetRepo, '--base', base, '--state-root', stateRoot, '--odw-bin', fakeOdw, '--runs-root', join(tempRoot, 'runs')],
    { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const output = JSON.parse(result.stdout)

  assert.equal(result.status, 0)
  assert.equal(output.ok, true)
  assert.equal(output.stage, undefined, 'a withheld record is not a record error')
  assert.equal(output.recordWithheld.truncatedFileCount, 2)
  assert.equal(output.recorded, undefined, 'nothing is stamped as recorded')
  assert.equal(existsSync(join(stateRoot, 'reviews.toml')), false, 'nothing may be recorded')
})
