/**
 * Replay a 25-pack interrupted review through the actual ODW adapter boundary.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'bun:test'
import { openJournal, reviewIdentity } from '../scripts/checkpoint-store.mjs'
import { dispatchCheckpoint } from '../scripts/checkpoint-review.mjs'

test('recover missing packs and audit separately without advancing partial history', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'recover-'))
  try {
    const repo = path.join(root, 'review')
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args])
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    git('remote', 'add', 'origin', 'https://example.invalid/fixtures/install.git')
    writeFileSync(path.join(repo, '.coderabbit.yaml'), 'reviews:\n  profile: assertive\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    git('switch', '-qc', 'topic')
    for (let n = 0; n < 25; n++) writeFileSync(path.join(repo, n + '.py'), 'x = 1\n')
    git('add', '.')
    git('commit', '-qm', 'change')
    const calls = path.join(root, 'calls')
    const run = (flag, fail, state = 'recover') => {
      writeFileSync(calls, '')
      const result = spawnSync('node', ['bin/dakar-review.mjs', '--base', 'main', '--repo-root', repo,
        '--state-root', path.join(root, state), '--runs-root', path.join(root, 'runs'), flag, 'demo',
        '--transaction-max-files', '1', '--max-luna-calls', '25', '--budget-gbp', '1', '--flex-attempts', '1'], {
        encoding: 'utf8', maxBuffer: 4000000, env: { ...process.env, CALLS: calls, FAIL_IDS: fail,
          PATH: path.join(import.meta.dir,'fixtures/checkpoint') + ':' + process.env.PATH, DAKAR_SKIP_CONTEXT_WARMUP: '1' },
      })
      const output = JSON.parse(result.stdout || '{}')
      assert.ok(output.checkpoint, result.stderr.slice(-400) + JSON.stringify(output).slice(0,400))
      return { ...output, calls: readFileSync(calls, 'utf8').trim().split('\n').sort() }
    }
    const first = run('--checkpoint', '-2[345]$')
    assert.equal(first.ok, false)
    assert.equal(first.calls.length, 25)
    assert.equal(first.checkpoint.slots.filter((s) => s.status === 'successful').length, 22)
    const second = run('--resume', '^audit$')
    assert.equal(second.ok, false)
    assert.deepEqual(second.calls, ['audit', 'luna-flex-23', 'luna-flex-24', 'luna-flex-25'])
    assert.equal(second.checkpoint.reused.length, 22)
    const final = run('--resume', '^$')
    assert.deepEqual(final.calls, ['audit'])
    assert.equal(final.ok, true)
    assert.equal(final.checkpoint.entries.length, 30)
    assert.equal(final.checkpoint.reused.length, 25)
    assert.ok(existsSync(final.stateFile))
    const clean = run('--checkpoint', '^$', 'clean')
    assert.equal(clean.ok, true)
    assert.deepEqual(final.candidates, clean.candidates)
    assert.deepEqual(final.findings, clean.findings)
    assert.deepEqual(final.checkpoint.slots, clean.checkpoint.slots)
    assert.ok(final.checkpoint.committedUsd > clean.checkpoint.committedUsd)
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 120000)

test('guard identity, writer exclusion, uncertain spend, retry limits and corruption', async () => {
  const stateRoot = mkdtempSync(path.join(tmpdir(), 'journal-'))
  const task = { taskId: 'one', adapter: 'finder', files: ['a'] }
  const plan = { budgetUsd: 3, reservedAuditUsd: 1, tasks: [{ task, prompt: 'check', usd: 1 }],
    flexRetry: { flexAttempts: 2, flexMaxBackoffSeconds: 0, flexInitialBackoffSeconds: 0 }, lanes: { terra: { adapter: 'audit' } } }
  const resume = { stateRoot, resume: 'fixture' }
  const args = { base: '1', head: '2', policy: '3', context: '4' }
  const id = reviewIdentity(args, plan, [])
  assert.equal(id, reviewIdentity({ ...args, perCallTimeoutSeconds: 900 }, plan, []))
  const request = { adapter: 'finder', prompt: 'check' }
  const controller = new AbortController()
  const context = (journal, invoke) => ({ journal, plan, invoke, started: new Set(), signal: controller.signal })
  try {
    const first = openJournal({ stateRoot, checkpoint: 'fixture' }, id, plan)
    assert.throws(() => openJournal(resume, id, plan), /EEXIST/u)
    await dispatchCheckpoint(context(first, async () => { controller.abort(); throw new Error('cancelled') }), request)
    assert.equal(first.state.slots[0].status, 'unknown')
    first.state.slots[0].status = 'in-flight'
    first.save()
    first.close()
    for (const key of Object.keys(args)) {
      assert.throws(() => openJournal(resume, reviewIdentity({ ...args, [key]: 'changed' }, plan, []), plan), /identity/u)
    }
    const retry = openJournal(resume, id, plan)
    assert.equal(retry.state.slots[0].status, 'unknown')
    const next = (invoke) => dispatchCheckpoint({ ...context(retry, invoke), signal: new AbortController().signal }, request)
    await next(async () => { throw new Error('timeout') })
    assert.deepEqual(retry.state.entries.map((e) => e.status), ['unknown', 'transient', 'refused'])
    retry.state.budgetUsd = 6
    await next(async () => { throw new Error('timeout') })
    await next(async () => '{}')
    await next(async () => '{}')
    assert.deepEqual(retry.state.entries.slice(3).map((e) => e.status), ['transient', 'transient', 'permanent'])
    retry.close()
    writeFileSync(path.join(stateRoot, 'dakar/checkpoints/fixture.json'), '{"state":{}}')
    assert.throws(() => openJournal(resume, id, plan), /Corrupt/u)
  } finally { rmSync(stateRoot, { recursive: true, force: true }) }
})
