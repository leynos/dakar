/**
 * Check bounded graph exchanges, evidence containment, and dispatch obligations.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { test } from 'bun:test'
import fc from 'fast-check'
import { distributeChanges } from '../src/workflows/dakar-review/distribution.ts'
import { buildFlexFinderPlan } from '../src/workflows/dakar-review/task-graph.ts'
import { runCompiledWorkflow } from './helpers/run-workflow.mjs'

const reviewBase = 'a'.repeat(40)
const headCommit = 'b'.repeat(40)
const basic = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'test/e.ts']
const edge = (from, to, relation = 'changed-call') => ({ side: 'head', from, to, relation, a: 1, b: 3 })

function fixture(mode = 'graph', edges = [edge(0, 2), edge(1, 3), edge(4, 2)], files = basic, capacity = 2) {
  const changeGraph = {
    version: 1, mode, reviewBase, headCommit, paths: files.map((head) => ({ base: head, head })), edges,
    provenance: { provider: 'codegraph-core', version: '3.16.0', native: 2, partial: false, unresolved: 0, excluded: 0, omitted: 0 },
  }
  const prepared = { stateFile: 'state', reviewBase, headCommit, commitCount: 1, changedFiles: files, changeGraph }
  const { packs } = buildFlexFinderPlan(prepared, {
    lunaRole: 'luna', maxTasks: 64, maxLunaFlexCalls: 16, transactionMaxFiles: capacity, maxFindings: 20,
  })
  return { packs, prepared, changeGraph }
}

test('graph mode exchanges owners within kind and retains cross-kind evidence', () => {
  const { packs, prepared } = fixture()
  const plan = distributeChanges(prepared, packs, 'graph', 12_000)
  assert.deepEqual(plan.packs.map((x) => x.files), [['b.ts', 'd.ts'], ['a.ts', 'c.ts'], ['test/e.ts']])
  assert.equal(plan.metrics.before, 24)
  assert.equal(plan.metrics.after, 8)
  assert.equal(plan.metrics.swaps, 1)
  assert.equal(plan.metrics.pointers, 2)
  assert.equal(JSON.parse(plan.packs[2].pointers[0]).to, 'c.ts')
  assert.deepEqual(packs[0].files, ['a.ts', 'b.ts'])
})

test('context mode only adds pointers with a hard budget for complete records', () => {
  const { packs, prepared, changeGraph } = fixture('context')
  changeGraph.paths.push({ head: 'support.ts', base: 'support.ts' })
  changeGraph.edges.push(edge(0, 5), edge(1, 5))
  const plan = distributeChanges(prepared, packs, 'context', 12_000)
  assert.deepEqual(plan.packs.map((x) => x.files), packs.map((x) => x.files))
  assert.equal(plan.packs[0].pointers.length, 2)
  assert.equal(plan.metrics.swaps, 0)
  assert.equal(distributeChanges(prepared, packs, 'context', 10).metrics.pointers, 0)
  assert.equal(distributeChanges(prepared, packs, 'path', 12_000), undefined)
})

test('stale, malformed and instruction-bearing packets never decide ownership', () => {
  for (const mutate of [
    (g) => { g.paths[0].head = '../a.ts' },
    (g) => { g.paths[0].base = '../a.ts' },
    (g) => { g.headCommit = reviewBase },
    (g) => { g.edges.push(edge(2, 0)) },
    (g) => { g.edges.push(edge(0, 0)) },
    (g) => { g.edges.push(edge(0, 5)) },
    (g) => { g.edges[0].a = 0 },
    (g) => { g.paths.push({ head: 'AGENTS.md', base: '' }); g.edges.push(edge(0, 5)) },
    (g) => { g.edges[0].weight = 100 },
    (g) => { g.paths.push({ head: 'x'.repeat(270_000), base: '' }) },
  ]) {
    const { packs, prepared, changeGraph } = fixture()
    mutate(changeGraph)
    assert.equal(distributeChanges(prepared, packs, 'graph', 12_000), undefined)
  }
})

test('arbitrary weighted graphs preserve kind, coverage, capacity, ordering and cut bounds', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 5 }), fc.uniqueArray(fc.integer({ min: 0, max: 119 })), (limit, codes) => {
    const files = Array.from({ length: 12 }, (_, i) => i < 8 ? i + '.js' : i + '.md')
    const edges = codes.map((code) => edge(Math.floor(code / 12), code % 12, ['changed-call', 'literal-link', 'import'][code % 3]))
      .filter((e) => e.from < e.to)
    const { prepared, packs, changeGraph } = fixture('graph', edges, files, limit)
    const result = distributeChanges(prepared, packs, 'graph', 12_000)
    assert.ok(result.metrics.after <= result.metrics.before)
    assert.deepEqual(result.packs.flatMap((pack) => pack.files).toSorted(), files.toSorted())
    for (const [i, pack] of result.packs.entries()) {
      assert.equal(pack.files.length, packs[i].files.length)
      assert.equal(pack.taskId, packs[i].taskId)
      assert.ok(pack.files.every((file) => file.endsWith(pack.kind === 'docs' ? '.md' : '.js')))
      assert.ok(pack.pointers.length <= 2)
    }
    changeGraph.edges = edges.toReversed()
    assert.deepEqual(distributeChanges(prepared, packs, 'graph', 12_000), result)
  }), { numRuns: 250 })
})

async function run(overrides = {}, wrong = false) {
  const { prepared } = fixture()
  const prompts = []
  const harness = await runCompiledWorkflow({
    args: { prepared, changeDistribution: 'graph', budgetGbp: 1, transactionMaxFiles: 2, ...overrides },
    agent: async (prompt, options) => {
      prompts.push(prompt)
      const length = options.label === 'luna-flex-3' ? 1 : 2
      const inspectedIndices = Array.from({ length }, (_, i) => wrong ? 0 : i)
      return {
        taskId: options.label, summary: 'done', candidates: [],
        metrics: { filesInspected: length, inspectedIndices, findingsProposed: 0 },
      }
    },
  })
  return { ...harness, prompts }
}

test('compiled workflow dispatches the admitted graph and refuses duplicate claimed inspections', async () => {
  const ok = await run()
  assert.equal(ok.result.ok, true)
  assert.equal(ok.result.metrics.distribution.swaps, 1)
  assert.equal(ok.result.metrics.requiredShards, 3)
  assert.match(ok.prompts[2], /Related locations.*\n.*c\.ts/u)
  assert.ok(ok.prompts.every((prompt) => prompt.includes('metrics.inspectedIndices')))
  const failed = await run({}, true)
  assert.equal(failed.result.stage, 'review')
  assert.equal(failed.result.ok, false)
  assert.equal(failed.result.recordInput, undefined)
  assert.ok(failed.agentCalls.every((call) => call.phase === 'Review'))
})

test('the caller cap wins before dispatch and unavailable enrichment keeps the baseline ledger', async () => {
  const capped = await run({ maxLunaFlexCalls: 2 })
  assert.equal(capped.result.stage, 'plan')
  assert.equal(capped.agentCalls.length, 0)
  const fallback = await run({ transactionMaxInputTokens: 1 })
  const path = await run({ changeDistribution: 'path', transactionMaxInputTokens: 1 })
  assert.equal(fallback.result.metrics.distribution.fallback, 'admission')
  assert.deepEqual(fallback.prompts, path.prompts)
  assert.deepEqual(fallback.result.metrics.ledger, path.result.metrics.ledger)
})
