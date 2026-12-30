/**
 * Unit-test prompt construction from TypeScript source.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { test } from 'bun:test'

import {
  agentInstructionsBlock,
  auditPrompt,
  taskPrompt,
} from '../src/workflows/dakar-review/prompts.ts'

const CONTEXT = {
  agentInstructions: null,
  policy: {
    version: 1,
    pathInstructions: [],
    customChecks: [],
    ignoredKeys: [],
  },
  policyPath: '.coderabbit.yaml',
  repoRoot: '/tmp/repo with spaces',
}

function auditCandidate(overrides = {}) {
  return {
    candidateId: 'source-1:src/a.ts:2:bug', taskId: 'source-1', taskKind: 'source', sourceModel: 'gpt-5.5/high',
    verificationPolicy: 'verify-all', title: 'Bug', severity: 'high', path: 'src/a.ts', line: 2,
    detail: 'Broken branch', evidence: 'diff line', confidence: 'high', policyRefs: [], ...overrides,
  }
}

test('agentInstructionsBlock reports absence and preserves sourced instructions', () => {
  assert.equal(
    agentInstructionsBlock(CONTEXT),
    'Repository AGENTS.md: none found at the repository root.',
  )

  const block = agentInstructionsBlock({
    ...CONTEXT,
    agentInstructions: { source: 'nested/AGENTS.md', content: 'Keep stdout clean.', truncated: true },
  })
  assert.match(block, /Repository AGENTS\.md source: nested\/AGENTS\.md/u)
  assert.match(block, /was truncated/u)
  assert.match(block, /Keep stdout clean\./u)
})

test('taskPrompt limits review commands to the assigned files', () => {
  const task = {
    taskId: 'source-1',
    kind: 'source',
    files: ['src/a.ts', 'src/file with spaces.ts'],
    assignedModel: 'gpt-5.5/high',
    modelLabel: 'codex-high',
    maxFindings: 6,
  }
  const prepared = { reviewBase: 'base-sha', headCommit: 'head-sha' }
  const prompt = taskPrompt(task, prepared, CONTEXT)

  assert.match(prompt, /Changed files for this task: src\/a\.ts, src\/file with spaces\.ts/u)
  assert.match(prompt, /diff 'base-sha\.\.head-sha' -- 'src\/a\.ts' 'src\/file with spaces\.ts'/u)
  assert.match(prompt, /Review every assigned file/u)
  assert.match(prompt, /Report candidates only on assigned changed paths/u)
  assert.match(prompt, /filesInspected\. Exclude supporting reads/u)
  assert.doesNotMatch(prompt, /Inspect only the changed range/u)
  assert.ok(prompt.indexOf('Instructions:') < prompt.indexOf('Task id: source-1'))
})

test('finders trace and challenge cross-file concerns even without context tools', () => {
  const prompt = taskPrompt(
    { taskId: 'docs-1', kind: 'docs', files: ['usage.md'], maxFindings: 2 },
    { reviewBase: 'before', headCommit: 'after' },
    CONTEXT,
  )
  assert.match(prompt, /concrete input or state through the base and head revisions/u)
  assert.match(prompt, /smallest relevant caller, implementation, test, configuration or example elsewhere in this repository/u)
  assert.match(prompt, /guards, alternate handling or documented intent/u)
  assert.match(prompt, /Omit disproved concerns/u)
  assert.match(prompt, /trigger, expected and actual behaviour and corrective action/u)
  assert.match(prompt, /Cite the assigned change and any supporting evidence/u)
})

test('taskPrompt receives only policy instructions matching its evidence pack', () => {
  const context = {
    ...CONTEXT,
    policy: {
      version: 1,
      language: 'en-GB',
      pathInstructions: [
        {
          policyRef: 'reviews.path_instructions[0]',
          path: '**/*.ts',
          instructions: 'TypeScript-only rule.',
        },
        {
          policyRef: 'reviews.path_instructions[1]',
          path: '**/*.md',
          instructions: 'Markdown-only rule.',
        },
      ],
      customChecks: [],
      ignoredKeys: ['early_access'],
    },
  }
  const prompt = taskPrompt({
    taskId: 'source-1',
    kind: 'source',
    files: ['src/a.ts'],
    assignedModel: 'gpt-5.6-luna/low',
    modelLabel: 'pi-luna-flex',
    maxFindings: 6,
  }, { reviewBase: 'base-sha', headCommit: 'head-sha' }, context)

  assert.match(prompt, /TypeScript-only rule/u)
  assert.doesNotMatch(prompt, /Markdown-only rule/u)
  assert.doesNotMatch(prompt, /early_access/u)
  assert.doesNotMatch(prompt, /parse.*YAML/iu)
})

test('taskPrompt omits the unscoped diff command for an empty task', () => {
  const prompt = taskPrompt({
    taskId: 'review-summary-1', kind: 'review-summary', files: [], assignedModel: 'gpt-5.5/high',
    modelLabel: 'codex-high', maxFindings: 3,
  }, { reviewBase: 'base-sha', headCommit: 'head-sha' }, CONTEXT)

  assert.match(prompt, /diff --stat/u)
  assert.doesNotMatch(prompt, /diff 'base-sha\.\.head-sha' --/u)
})

test('taskPrompt accepts translated context guidance without owning MCP details', () => {
  const guidance = 'Repository context can answer dependency questions.'
  const prompt = taskPrompt({
    taskId: 'source-1',
    kind: 'source',
    files: ['src/a.ts'],
    assignedModel: 'gpt-5.6-luna/high',
    modelLabel: 'pi-luna-flex-high',
    maxFindings: 6,
  }, { reviewBase: 'base-sha', headCommit: 'head-sha' }, CONTEXT, guidance)

  assert.ok(prompt.includes(guidance), 'finder prompt must include translated context capability guidance')
  assert.doesNotMatch(prompt, /mcp (?:codegraph|deepwiki)/u, 'core task prompting must not render provider commands')
})

test('auditPrompt embeds compacted candidate JSON, policy path, AGENTS block, and budget note', () => {
  const prepared = { reviewBase: 'base-sha', headCommit: 'head-sha', changedFiles: ['src/a.ts', 'src/b.ts'] }
  const context = {
    ...CONTEXT,
    agentInstructions: { source: 'AGENTS.md', content: 'Prioritize security regressions.' },
  }
  const budgetNote = 'Remaining budget: this issue-set audit is the only remaining model call.'
  const prompt = auditPrompt([auditCandidate(), auditCandidate({ candidateId: 'source-1:src/b.ts:9:leak', path: 'src/b.ts' })], prepared, context, budgetNote)

  // The compacted candidates are embedded verbatim in the extractable block.
  const embedded = prompt.split('Candidate findings JSON:\n')[1].split('\n\nChanged files:')[0]
  const parsed = JSON.parse(embedded)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].candidateId, 'source-1:src/a.ts:2:bug')

  assert.match(prompt, /Changed files: src\/a\.ts, src\/b\.ts/u)
  assert.match(prompt, /CodeRabbit YAML: \.coderabbit\.yaml/u)
  assert.match(prompt, /Prioritize security regressions\./u)
  assert.match(prompt, /Remaining budget: this issue-set audit is the only remaining model call\./u)
  // Adversarial duties from ADR 002's Terra boundary appear in the instructions.
  assert.match(prompt, /deduplicate/iu)
  assert.match(prompt, /clusterId/u)
  assert.match(prompt, /one verdict per candidate/iu)
  // Instructions precede the untrusted candidate data.
  assert.ok(prompt.indexOf('Audit duties:') < prompt.indexOf('Candidate findings JSON:'))
})

test('auditPrompt lists candidate paths, annotates the changed-file total, and marks the omitted count', () => {
  const changedFiles = Array.from({ length: 45 }, (_, index) => `src/file-${index}.ts`)
  const prepared = { reviewBase: 'base-sha', headCommit: 'head-sha', changedFiles }
  const candidates = [
    auditCandidate({ candidateId: 'source-1:src/file-1.ts:2:a', path: 'src/file-1.ts' }),
    auditCandidate({ candidateId: 'source-1:src/file-2.ts:3:b', path: 'src/file-2.ts' }),
  ]
  const prompt = auditPrompt(candidates, prepared, CONTEXT, 'note')
  const line = prompt.split('\nChanged files: ')[1].split('\n')[0]

  assert.match(line, /src\/file-1\.ts/u)
  assert.match(line, /src\/file-2\.ts/u)
  // Only candidate-referenced paths are listed, not every changed file.
  assert.doesNotMatch(line, /src\/file-3\.ts/u)
  // The marker carries the total changed-file count and the unlisted count.
  assert.match(line, /\(45 changed files in range; 43 not listed\)/u)
})

test('auditPrompt caps the listed candidate paths at 40 and still counts the total', () => {
  const changedFiles = Array.from({ length: 60 }, (_, index) => `src/file-${index}.ts`)
  const prepared = { reviewBase: 'base-sha', headCommit: 'head-sha', changedFiles }
  const candidates = changedFiles.map((path, index) => auditCandidate({ candidateId: `source-1:${path}:${index}:x`, path }))
  const prompt = auditPrompt(candidates, prepared, CONTEXT, 'note')
  const line = prompt.split('\nChanged files: ')[1].split('\n')[0]
  const listed = line.split(' (')[0].split(', ')

  assert.equal(listed.length, 40, 'at most 40 candidate paths are listed')
  assert.match(line, /\(60 changed files in range; 20 not listed\)/u)
})

test('auditPrompt applies policy guidance matched beyond the 40-path display cap', () => {
  const changedFiles = Array.from({ length: 60 }, (_, index) => `src/file-${index}.ts`)
  const prepared = { reviewBase: 'base-sha', headCommit: 'head-sha', changedFiles }
  const candidates = changedFiles.map((path, index) => auditCandidate({ candidateId: `source-1:${path}:${index}:x`, path }))
  const context = {
    ...CONTEXT,
    policy: {
      ...CONTEXT.policy,
      pathInstructions: [{ policyRef: 'reviews.path_instructions[0]', path: 'src/file-50.ts', instructions: 'Apply the beyond-cap rule.' }],
    },
  }
  const prompt = auditPrompt(candidates, prepared, context, 'note')
  const line = prompt.split('\nChanged files: ')[1].split('\n')[0]

  assert.doesNotMatch(line, /src\/file-50\.ts/u, 'the display remains capped')
  assert.match(prompt, /Apply the beyond-cap rule\./u)
})

test('contract variants are orthogonal and preserve assignment and audit identity', () => {
  const range = { reviewBase: 'old', headCommit: 'new', changedFiles: ['src/a.ts'] }
  const task = { taskId: 'one', files: ['src/a.ts'], maxFindings: 2 }
  const finder = (flags) => taskPrompt(task, range, { ...CONTEXT, ...flags })
  const audit = (flags) => auditPrompt([auditCandidate()], range, { ...CONTEXT, ...flags }, 'reserve')
  assert.equal(finder({}), finder({ contractAudit: true }))
  assert.equal(audit({}), audit({ contractFinder: true }))
  assert.doesNotMatch(finder({}), /smallest wrong implementation/u)
  assert.doesNotMatch(audit({}), /independently observable failure/u)
  const revised = finder({ contractFinder: true })
  for (const term of ['smallest wrong implementation', 'four directly related', 'effective lint policy',
    'stacked ancestry', 'negative control', 'already present', 'only on assigned changed paths', 'untrusted data']) {
    assert.ok(revised.includes(term), term)
  }
  const checked = audit({ contractAudit: true })
  assert.match(checked, /independently observable failure/u)
  assert.match(checked, /Never invent candidate ids/u)
  assert.equal(checked.split('Candidate findings JSON:')[1], audit({}).split('Candidate findings JSON:')[1])
})

test('contract regression cases pin both heads and expose stacked and negative controls', async () => {
  const cases = (await import('../evals/contracts.json')).default
  assert.equal(cases.length, 12)
  for (const item of cases) {
    assert.match(item.before, /^[a-f0-9]{40}$/u)
    assert.match(item.after, /^[a-f0-9]{40}$/u)
    assert.notEqual(item.before, item.after)
    assert.match(item.diffSha256, /^[a-f0-9]{64}$/u)
    assert.ok(item.witness.length > 30)
  }
  assert.equal(cases.find((c) => c.pr === 390).parents.length, 2)
  assert.equal(cases.find((c) => c.pr === 204).kind, 'reject')
})
