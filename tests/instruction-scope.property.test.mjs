/**
 * Property-based coverage for the proved instruction-scope kernel.
 *
 * The LemmaScript proof covers the kernel's arithmetic; these properties run
 * the same shipped functions against independently written oracles in
 * milliseconds, so a specification or translation regression is caught before
 * a prover run. The policy properties additionally check segment-wise locality,
 * determinism under permutation, and the diagnostic sort and uniqueness rules.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import fc from 'fast-check'
import { resolveInstructionScope } from '../src/workflows/dakar-review/instruction-scope.ts'
import { selectWithinBudget } from '../src/workflows/dakar-review/instruction-scope-kernel.ts'
/** Largest per-file length in the generated domain, in code units. */
const LENGTH_MAX = 3_000
/** Largest ranking length in the generated domain. */
const MAX_ENTRIES = 64
/** Largest budget in the generated domain, above every generated total. */
const BUDGET_MAX = 200_000
/** Sum every element; `Array#reduce` is banned by the repository lint policy. */
function sumOf(values) {
  let total = 0
  for (const value of values) total += value
  return total
}
/** Sum the first `count` ranked lengths directly from the ranking order. */
function selectedLength(lengths, ranking, count) {
  let total = 0
  for (let index = 0; index < count; index += 1) total += lengths[ranking[index]]
  return total
}
/** Independent selection oracle: accumulate first, then decide. */
function oracle(lengths, ranking, budget) {
  let total = 0
  let count = 0
  for (const index of ranking) {
    total += lengths[index]
    if (total > budget) break
    count += 1
  }
  return ranking.slice(0, count)
}
/** Every index into `lengths`, in order. */
function indicesOf(lengths) {
  return lengths.map((_, index) => index)
}
/** Lengths, a ranking over every index, and a budget in one of three regimes. */
const selectionScenario = fc
  .array(fc.integer({ min: 0, max: LENGTH_MAX }), { minLength: 0, maxLength: MAX_ENTRIES })
  .chain((lengths) => {
    const total = sumOf(lengths)
    const cappedTotal = Math.min(total, BUDGET_MAX)
    return fc.record({
      lengths: fc.constant(lengths),
      ranking: fc.shuffledSubarray(indicesOf(lengths)),
      budget: fc.oneof(fc.constant(total), fc.constant(0), fc.nat({ max: cappedTotal })),
    })
  })
const nonNegativeLengths = fc.array(fc.integer({ min: 0, max: LENGTH_MAX }), {
  minLength: 0,
  maxLength: MAX_ENTRIES,
})
const positiveLengths = fc.array(fc.integer({ min: 1, max: LENGTH_MAX }), {
  minLength: 2,
  maxLength: MAX_ENTRIES,
})
const fullScenario = nonNegativeLengths.chain((lengths) =>
  fc.record({
    lengths: fc.constant(lengths),
    ranking: fc.shuffledSubarray(indicesOf(lengths)),
    budget: fc.constant(sumOf(lengths)),
  }),
)
const emptyScenario = positiveLengths.chain((lengths) =>
  fc.record({
    lengths: fc.constant(lengths),
    ranking: fc.shuffledSubarray(indicesOf(lengths)),
    budget: fc.constant(0),
  }),
)
const partialScenario = positiveLengths.chain((lengths) =>
  fc
    .shuffledSubarray(indicesOf(lengths), { minLength: 2 })
    .chain((ranking) =>
      fc.integer({ min: 1, max: ranking.length - 1 }).map((count) => ({
        lengths,
        ranking,
        budget: selectedLength(lengths, ranking, count),
      })),
    ),
)
const coverageScenario = fc.oneof(fullScenario, emptyScenario, partialScenario)
describe('selectWithinBudget properties', () => {
  test('agrees with the independent oracle', () => {
    fc.assert(
      fc.property(fc.oneof(selectionScenario, coverageScenario), ({ lengths, ranking, budget }) => {
        assert.deepEqual(selectWithinBudget(lengths, ranking, budget), oracle(lengths, ranking, budget))
      }),
      { numRuns: 500 },
    )
  })
  test('returns a prefix of the ranking whose lengths fit the budget', () => {
    fc.assert(
      fc.property(fc.oneof(selectionScenario, coverageScenario), ({ lengths, ranking, budget }) => {
        const selected = selectWithinBudget(lengths, ranking, budget)
        assert.deepEqual(selected, ranking.slice(0, selected.length))
        assert.ok(selectedLength(lengths, ranking, selected.length) <= budget)
      }),
      { numRuns: 500 },
    )
  })
  test('is maximal: one more ranked entry would exceed the budget', () => {
    fc.assert(
      fc.property(fc.oneof(selectionScenario, coverageScenario), ({ lengths, ranking, budget }) => {
        const selected = selectWithinBudget(lengths, ranking, budget)
        if (selected.length === ranking.length) return
        const nextLength = lengths[ranking[selected.length]]
        assert.ok(selectedLength(lengths, ranking, selected.length) + nextLength > budget)
      }),
      { numRuns: 500 },
    )
  })
  test('the corpus exercises full, partial, and empty selections', () => {
    const outcomeOf = ({ lengths, ranking, budget }) => {
      const selected = selectWithinBudget(lengths, ranking, budget)
      return selected.length === ranking.length ? 'full' : selected.length === 0 ? 'empty' : 'partial'
    }
    fc.statistics(selectionScenario, outcomeOf, { numRuns: 500, seed: 20_261_201 })
    fc.statistics(coverageScenario, outcomeOf, { numRuns: 300, seed: 20_261_201 })
    const counts = { full: 0, partial: 0, empty: 0 }
    fc.assert(
      fc.property(coverageScenario, (scenario) => {
        counts[outcomeOf(scenario)] += 1
      }),
      { numRuns: 300, seed: 20_261_201 },
    )
    const total = counts.full + counts.partial + counts.empty
    assert.ok(counts.full / total > 0.1, `full selections too rare: ${counts.full}/${total}`)
    assert.ok(counts.partial / total > 0.1, `partial selections too rare: ${counts.partial}/${total}`)
    assert.ok(counts.empty / total > 0.1, `empty selections too rare: ${counts.empty}/${total}`)
  })
})
/** Directory segments used by the policy generators. */
const SEGMENT_ALPHABET = ['a', 'b', 'ab', 'a-b', 'A']
/** Malformed paths that must be counted and given the root chain only. */
const MALFORMED_PATHS = ['/abs.ts', 'a//b.ts', 'a/./b.ts', 'a/../b.ts', 'a\\b.ts', '"caf\\303\\251.ts"']
/** Build one accepted instruction file value. */
function policyFile(path, truncated = false) {
  const segments = path.split('/')
  segments.pop()
  return { path, scope: { kind: 'directory', segments }, objectId: `oid:${path}`, content: 'text', truncated }
}
const directoryArb = fc.array(fc.constantFrom(...SEGMENT_ALPHABET), { minLength: 0, maxLength: 6 })
const fileNameArb = fc.constantFrom('x.ts', 'y.mjs', 'z.md')
// Grow a monorepo-like tree by repeatedly extending an existing directory, so
// multi-level instruction chains and near-miss siblings occur often.
const catalogueArb = fc
  .array(fc.tuple(fc.nat({ max: 32 }), fc.constantFrom(...SEGMENT_ALPHABET)), { minLength: 0, maxLength: 40 })
  .map((extensions) => {
    const directories = [[]]
    for (const [parentSelector, segment] of extensions) {
      const parent = directories[parentSelector % directories.length]
      if (parent.length >= 6) continue
      directories.push([...parent, segment])
    }
    const seen = new Set()
    const files = []
    for (const directory of directories) {
      const path = [...directory, 'AGENTS.md'].join('/')
      if (seen.has(path)) continue
      seen.add(path)
      files.push(policyFile(path))
    }
    return files
  })
const changedPathArb = directoryArb.chain((directory) =>
  fileNameArb.map((name) => [...directory, name].join('/')),
)
const policyScenario = catalogueArb.chain((files) => {
  const directories = files.map((file) => file.path.split('/').slice(0, -1))
  const underCatalogue = fc
    .tuple(fc.nat({ max: directories.length - 1 }), fileNameArb)
    .map(([index, name]) => [...directories[index], name].join('/'))
  const pathArb = fc.oneof(underCatalogue, changedPathArb)
  const instructionChangeArb = fc
    .tuple(fc.nat({ max: directories.length - 1 }), fc.constantFrom('AGENTS.md', 'agents.md'))
    .map(([index, name]) => [...directories[index], name].join('/'))
  return fc.record({
    files: fc.constant(files),
    paths: fc.array(pathArb, { maxLength: 60 }),
    renames: fc.array(fc.record({ from: pathArb, to: pathArb }), { maxLength: 10 }),
    instructionChanges: fc.array(instructionChangeArb, { maxLength: 10 }),
  })
})
const malformedScenario = fc.record({
  files: catalogueArb,
  paths: fc.array(fc.constantFrom(...MALFORMED_PATHS), { maxLength: 20 }),
})
/** Independent oracle: filter catalogue directories by whole-segment ancestry. */
function oracleChain(files, path) {
  const parent = path.split('/').slice(0, -1)
  const applicable = []
  for (const file of files) {
    const directory = file.path.split('/').slice(0, -1)
    if (directory.length > parent.length) continue
    let matches = true
    for (let index = 0; index < directory.length; index += 1) {
      if (directory[index] !== parent[index]) {
        matches = false
        break
      }
    }
    if (matches) applicable.push({ path: file.path, depth: directory.length })
  }
  applicable.sort((left, right) => left.depth - right.depth)
  return applicable.map((entry) => entry.path)
}
/** Chain file paths for the group containing `path`. */
function reportChain(report, path) {
  const chain = report.chains.find((candidate) => candidate.paths.includes(path))
  return chain.fileIndices.map((index) => report.files[index].path)
}
/** True when one directory is a proper textual prefix of the other but not a segment prefix. */
function isNearMiss(left, right) {
  if (left === right || left === '' || right === '') return false
  const [shorter, longer] = left.length < right.length ? [left, right] : [right, left]
  return longer.startsWith(shorter) && !longer.startsWith(`${shorter}/`)
}
describe('instruction scope properties', () => {
  test('every chain matches the independent segment-wise oracle', () => {
    fc.assert(
      fc.property(policyScenario, ({ files, paths, renames, instructionChanges }) => {
        const report = resolveInstructionScope('base-sha', files, { paths, renames, instructionChanges }, [])
        const expected = new Set([...paths, ...renames.flatMap((rename) => [rename.from, rename.to])])
        const reported = report.chains.flatMap((chain) => chain.paths)
        assert.equal(reported.length, expected.size)
        assert.deepEqual(new Set(reported), expected)
        for (const chain of report.chains) {
          for (const path of chain.paths) {
            const actual = chain.fileIndices.map((index) => report.files[index].path)
            assert.deepEqual(actual, oracleChain(files, path))
          }
        }
      }),
      { numRuns: 200 },
    )
  })
  test('adding an instruction file changes only the chains beneath its directory', () => {
    fc.assert(
      fc.property(policyScenario, directoryArb, changedPathArb, (scenario, directory, path) => {
        const existing = new Set(scenario.files.map((file) => file.path))
        const added = [...directory, 'AGENTS.md'].join('/')
        fc.pre(!existing.has(added))
        const files = [...scenario.files, policyFile(added)]
        const changes = { paths: [path], renames: [], instructionChanges: [] }
        const before = resolveInstructionScope('base-sha', scenario.files, changes, [])
        const after = resolveInstructionScope('base-sha', files, changes, [])
        const parent = path.split('/').slice(0, -1)
        const governs = directory.length <= parent.length && directory.every((segment, index) => segment === parent[index])
        const beforeChain = reportChain(before, path)
        const afterChain = reportChain(after, path)
        if (governs) {
          assert.deepEqual(afterChain, oracleChain(files, path))
          assert.equal(afterChain.includes(added), true)
        } else {
          assert.deepEqual(afterChain, beforeChain)
        }
      }),
      { numRuns: 200 },
    )
  })
  test('the report is identical under any permutation of files and paths', () => {
    fc.assert(
      fc.property(policyScenario, fc.integer({ min: 0, max: 1_000_000 }), (scenario, seed) => {
        const shuffledFiles = fc.sample(fc.shuffledSubarray(scenario.files, { minLength: scenario.files.length }), {
          numRuns: 1,
          seed,
        })[0]
        const shuffledPaths = fc.sample(fc.shuffledSubarray(scenario.paths, { minLength: scenario.paths.length }), {
          numRuns: 1,
          seed: seed + 1,
        })[0]
        const shuffledChanges = fc.sample(
          fc.shuffledSubarray(scenario.instructionChanges, { minLength: scenario.instructionChanges.length }),
          { numRuns: 1, seed: seed + 2 },
        )[0]
        const shuffledRenames = fc.sample(
          fc.shuffledSubarray(scenario.renames, { minLength: scenario.renames.length }),
          { numRuns: 1, seed: seed + 3 },
        )[0]
        const supplied = [
          { code: 'entry-too-large', severity: 'warning', ruleId: 'dakar/instruction/entry-too-large', path: 'AGENTS.md' },
          { code: 'entry-symlink', severity: 'warning', ruleId: 'dakar/instruction/entry-symlink', path: 'a/AGENTS.md' },
        ]
        const shuffledSupplied = fc.sample(
          fc.shuffledSubarray(supplied, { minLength: supplied.length }),
          { numRuns: 1, seed: seed + 4 },
        )[0]
        const original = resolveInstructionScope('base-sha', scenario.files, scenario, supplied)
        const permuted = resolveInstructionScope(
          'base-sha',
          shuffledFiles,
          { paths: shuffledPaths, renames: shuffledRenames, instructionChanges: shuffledChanges },
          shuffledSupplied,
        )
        assert.deepEqual(permuted, original)
      }),
      { numRuns: 100 },
    )
  })
  test('diagnostics are unique and sorted by code and path', () => {
    fc.assert(
      fc.property(policyScenario, ({ files, paths, renames, instructionChanges }) => {
        const truncated = files.map((file, index) => (index % 2 === 0 ? { ...file, truncated: true } : file))
        const report = resolveInstructionScope('base-sha', truncated, { paths, renames, instructionChanges }, [])
        const keys = report.diagnostics.map(
          (diagnostic) => `${diagnostic.code}\u0000${diagnostic.path ?? ''}\u0000${diagnostic.count ?? ''}`,
        )
        assert.equal(new Set(keys).size, keys.length)
        for (let index = 1; index < report.diagnostics.length; index += 1) {
          const previous = report.diagnostics[index - 1]
          const current = report.diagnostics[index]
          assert.ok(previous.code <= current.code)
          if (previous.code === current.code) assert.ok((previous.path ?? '') <= (current.path ?? ''))
        }
        const truncatedFiles = truncated.filter((file) => file.truncated)
        assert.equal(
          report.diagnostics.filter((diagnostic) => diagnostic.code === 'content-truncated').length,
          truncatedFiles.length,
        )
      }),
      { numRuns: 200 },
    )
  })
  test('malformed paths keep the root chain and are counted once each', () => {
    fc.assert(
      fc.property(malformedScenario, ({ files, paths }) => {
        const report = resolveInstructionScope('base-sha', files, { paths, renames: [], instructionChanges: [] }, [])
        const expected = oracleChain(files, '')
        for (const path of new Set(paths)) {
          assert.deepEqual(reportChain(report, path), expected)
        }
        const counted = report.diagnostics.filter((diagnostic) => diagnostic.code === 'path-unresolvable')
        if (paths.length === 0) assert.equal(counted.length, 0)
        else {
          assert.equal(counted.length, 1)
          assert.equal(counted[0].count, new Set(paths).size)
        }
      }),
      { numRuns: 200 },
    )
  })
  test('the corpus exercises deep chains, near-miss siblings, and scope changes', () => {
    const counts = { deep: 0, nearMiss: 0, scopeChange: 0 }
    const samples = fc.sample(policyScenario, { numRuns: 300, seed: 20_261_201 })
    for (const scenario of samples) {
      const report = resolveInstructionScope('base-sha', scenario.files, scenario, [])
      if (report.chains.some((chain) => chain.fileIndices.length >= 3)) counts.deep += 1
      const directories = scenario.files.map((file) => file.path.split('/').slice(0, -1).join('/'))
      if (
        scenario.paths.some((path) => {
          const parent = path.split('/').slice(0, -1).join('/')
          return directories.some((directory) => isNearMiss(directory, parent))
        })
      ) {
        counts.nearMiss += 1
      }
      if (report.diagnostics.some((diagnostic) => diagnostic.code === 'path-scope-changed')) counts.scopeChange += 1
    }
    const total = samples.length
    assert.ok(counts.deep / total > 0.1, `deep chains too rare: ${counts.deep}/${total}`)
    assert.ok(counts.nearMiss / total > 0.1, `near-miss siblings too rare: ${counts.nearMiss}/${total}`)
    assert.ok(counts.scopeChange / total > 0.05, `scope changes too rare: ${counts.scopeChange}/${total}`)
  })
})
