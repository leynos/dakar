/**
 * Validate the ODW dry-run contract exposed by the review workflow.
 *
 * The tests launch the workflow in dry-run mode so schema and routing metadata
 * stay executable without dispatching live review agents.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { getTestedExample, loadTestedExamples } from '../scripts/tested-examples.mjs'

function runDryRun(args = {}) {
  const runsRoot = mkdtempSync(join(tmpdir(), 'dakar-odw-dry-run-'))
  const output = execFileSync(
    'odw',
    [
      'run',
      'workflows/dakar-review.js',
      '--runs-root',
      runsRoot,
      '--source',
      '.',
      '--wait',
      '--timeout',
      '20',
      '--args',
      JSON.stringify({ dryRun: true, ...args }),
    ],
    {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const jsonStart = output.indexOf('{')
  assert.notEqual(jsonStart, -1, `dry-run output did not include JSON:\n${output}`)
  return JSON.parse(output.slice(jsonStart))
}

function runDocumentedDryRun(identifier, examples) {
  const example = getTestedExample(identifier, examples)
  const workflowPath = /^odw run (\S+)/mu.exec(example.code)?.[1]
  assert.equal(workflowPath, 'workflows/dakar-review.js', `${identifier} must run the published review workflow`)
  const args = /--args '([^']+)'/u.exec(example.code)?.[1]
  assert.ok(args, `${identifier} must provide a complete JSON argument object`)
  const parsedArgs = JSON.parse(args)
  assert.equal(parsedArgs.dryRun, true, `${identifier} must set dryRun to true`)
  return runDryRun(parsedArgs)
}

test('the published direct ODW examples run as dry runs', () => {
  const examples = loadTestedExamples()
  for (const identifier of [
    'users-guide-direct-workflow',
    'users-guide-state-root-direct-workflow',
    'users-guide-tuning-workflow',
  ]) {
    const result = runDocumentedDryRun(identifier, examples)
    assert.equal(result.ok, true, `${identifier} must complete`)
    assert.equal(result.dryRun, true, `${identifier} must not dispatch model agents`)
    assert.equal(result.workflowVersion, 'divide-and-conquer-v1')
  }
})

test('the published dry-run result matches the workflow output', () => {
  const examples = loadTestedExamples()
  const documented = JSON.parse(getTestedExample('users-guide-dry-run-result', examples).code)
  const result = runDryRun()

  for (const [key, value] of Object.entries(documented)) {
    assert.deepEqual(result[key], value, `documented dry-run field '${key}' must match`)
  }
})

test('dry-run exposes routed workflow contract', () => {
  const result = runDryRun({
    maxTasks: 6,
    maxCandidates: 12,
    maxFindings: 4,
    repoRoot: '/tmp/dakar-checkout',
  })

  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.workflowVersion, 'divide-and-conquer-v1')
  assert.equal(result.repoRoot, '/tmp/dakar-checkout')
  assert.equal(result.config, 'auto')
  assert.equal(result.synthesisModel, 'gpt-5.5/high')
  assert.equal(result.synthesisAdapter, 'codex-high')
  assert.deepEqual(result.taskKinds, ['docs', 'config', 'tests', 'source', 'review-summary'])
  assert.equal(result.limits.maxTasks, 6)
  assert.equal(result.flexLimits.shardCap, 6)
  assert.equal(result.limits.maxCandidates, 12)
  assert.equal(result.limits.maxFindings, 4)
  assert.equal(result.limits.maxAuditCandidates, 30)
  assert.equal(result.routingPolicy, 'deterministic-flex-v1')
  assert.ok(Array.isArray(result.defaultTaskGraph))
  assert.ok(result.defaultTaskGraph.length >= 3)
  assert.ok(result.defaultTaskGraph.every((task) => task.taskId && task.assignedModel && task.adapter))
  assert.equal(result.candidateSchema.properties.candidates.type, 'array')
  assert.equal(result.verdictSchema.properties.status.enum.includes('accepted'), true)
  assert.equal(result.auditSchema.required.includes('verdicts'), true)
  assert.equal(result.auditSchema.properties.verdicts.items.properties.clusterId.type, 'string')
  assert.equal(result.synthesisSchema, undefined)
})

test('dry-run reports the Flex lanes, budget, and reserved audit estimate', () => {
  const result = runDryRun()

  assert.deepEqual(result.lanes.luna, {
    role: 'luna', model: 'gpt-5.6-luna', adapter: 'pi-luna-flex-high', serviceTier: 'flex', reasoning: 'high',
  })
  assert.deepEqual(result.lanes['luna-medium'], {
    role: 'luna-medium', model: 'gpt-5.6-luna', adapter: 'pi-luna-flex-medium', serviceTier: 'flex', reasoning: 'medium',
  })
  assert.deepEqual(result.lanes['luna-low'], {
    role: 'luna-low', model: 'gpt-5.6-luna', adapter: 'pi-luna-flex', serviceTier: 'flex', reasoning: 'low',
  })
  assert.deepEqual(result.lanes.terra, {
    role: 'terra', model: 'gpt-5.6-terra', adapter: 'pi-terra-flex-high', serviceTier: 'flex', reasoning: 'high',
  })
  assert.equal(result.budgetGbp, 0.15)
  assert.equal(result.pricingTableVersion, '2026-08-13')
  // Reserved Terra audit worst case: (48000 + 13000) x 1.25/1e6 + 5000 x 6/1e6 = 0.10625.
  assert.ok(Math.abs(result.reservedAuditUsd - 0.10625) < 1e-9, `reservedAuditUsd was ${result.reservedAuditUsd}`)
  // The chain-level worst case surfaces the full retry cost of the audit for
  // operators without admission reserving it: one attempt's reserve times the
  // Flex attempt count.
  assert.ok(
    Math.abs(result.reservedAuditChainUsd - result.reservedAuditUsd * result.flexRetry.flexAttempts) < 1e-9,
    `reservedAuditChainUsd was ${result.reservedAuditChainUsd}`,
  )
  assert.equal(result.flexLimits.maxLunaFlexCalls, 16)
  assert.equal(result.flexLimits.transactionMaxFiles, 5)
  assert.equal(result.flexLimits.transactionMaxInputTokens, 12000)
  assert.equal(result.flexLimits.transactionMaxOutputTokens, 2000)
  assert.equal(result.flexLimits.terraMaxInputTokens, 48000)
  assert.equal(result.flexLimits.terraMaxOutputTokens, 5000)
  assert.equal(result.flexLimits.adapterOverheadTokens, 13000)
})

test('dry-run reports the Flex retry schedule and worst-case timeout budget', () => {
  const result = runDryRun()

  assert.deepEqual(result.flexRetry, {
    flexAttempts: 3,
    flexInitialBackoffSeconds: 30,
    flexMaxBackoffSeconds: 120,
    flexJitterSeconds: 10,
    perCallTimeoutSeconds: 300,
  })
  // Pack chain plus audit chain: 2 * (3 * 300 + (30 + 10) + (60 + 10)) = 2020.
  assert.equal(result.worstCaseReviewSeconds, 2020)
  assert.ok(result.worstCaseReviewSeconds < 3600, 'the worst case must fit the outer --timeout 3600')
})

test('dry-run honours a custom audit cap and clamps an unknown routing policy', () => {
  // Only 'deterministic-flex-v1' is a live routing policy, so an unknown value
  // clamps to it rather than being echoed back into the dry-run contract.
  const result = runDryRun({ maxAuditCandidates: 7, routingPolicy: 'legacy' })

  assert.equal(result.limits.maxAuditCandidates, 7)
  assert.equal(result.routingPolicy, 'deterministic-flex-v1')
})

test('dry-run ignores a supplied prepared review and does not echo it', () => {
  const result = runDryRun({
    prepared: { ok: true, stateFile: '/tmp/reviews.toml', reviewBase: 'a'.repeat(40), headCommit: 'b'.repeat(40), commitCount: 2, changedFiles: ['src/a.ts'] },
  })

  assert.equal(result.ok, true)
  assert.equal(result.dryRun, true)
  assert.equal(result.prepared, undefined)
})

test('dry-run routes requested reasoning through ODW adapters', () => {
  const result = runDryRun({
    models: [
      { label: 'review-high', model: 'gpt-5.5', reasoning: 'high', role: 'high' },
      { label: 'review-medium', model: 'gpt-5.5', reasoning: 'medium', role: 'medium' },
      { label: 'review-mini', model: 'gpt-5.4-mini', reasoning: 'low', role: 'mini' },
      { label: 'review-spark', model: 'gpt-5.3-codex-spark', reasoning: 'low', role: 'spark' },
    ],
    synthesisModel: 'gpt-5.5',
    synthesisReasoning: 'medium',
  })

  const tasksByKind = new Map(result.defaultTaskGraph.map((task) => [task.kind, task]))
  assert.equal(tasksByKind.get('source').adapter, 'codex-high')
  assert.equal(tasksByKind.get('source').model, 'gpt-5.5')
  assert.equal(tasksByKind.get('tests').adapter, 'codex-medium')
  assert.equal(tasksByKind.get('tests').model, 'gpt-5.5')
  assert.equal(tasksByKind.get('docs').adapter, 'codex-low')
  assert.equal(tasksByKind.get('docs').model, 'gpt-5.4-mini')
  assert.equal(tasksByKind.get('config').adapter, 'codex-low')
  assert.equal(tasksByKind.get('review-summary').adapter, 'codex-low')
  assert.equal(result.synthesisAdapter, 'codex-medium')
  assert.equal(result.synthesisModel, 'gpt-5.5/medium')
})

test('dry-run rejects malformed model and limit inputs in favour of safe defaults', () => {
  const result = runDryRun({
    maxTasks: 'not-a-number',
    maxCandidates: 0,
    maxFindings: -4,
    models: [],
  })

  assert.deepEqual(result.limits, { maxTasks: 64, maxCandidates: 30, maxFindings: 20, maxAuditCandidates: 30 })
  assert.deepEqual(result.models, [
    'gpt-5.5/medium',
    'gpt-5.5/high',
    'gpt-5.4-mini/medium',
    'gpt-5.3-codex-spark/medium',
  ])
})

test('dry-run always retains the mandatory review summary within a small task budget', () => {
  const result = runDryRun({ maxTasks: 1 })
  assert.equal(result.defaultTaskGraph.length, 1)
  assert.equal(result.defaultTaskGraph[0].kind, 'review-summary')
})

test('dry-run clamps oversized limits to explicit ceilings', () => {
  const result = runDryRun({ maxTasks: 999, maxCandidates: 9999, maxFindings: 999 })
  assert.deepEqual(result.limits, { maxTasks: 64, maxCandidates: 1000, maxFindings: 200, maxAuditCandidates: 30 })
})

test('dry-run treats positive sub-unit limits as invalid defaults', () => {
  const result = runDryRun({ maxTasks: 0.5, maxCandidates: 0.9, maxFindings: 0.1 })
  assert.deepEqual(result.limits, { maxTasks: 64, maxCandidates: 30, maxFindings: 20, maxAuditCandidates: 30 })
})
