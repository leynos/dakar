/**
 * Property-based coverage for the proved instruction-scope kernel.
 *
 * The LemmaScript proof covers every input; these properties run the same
 * shipped functions against an independently written oracle in milliseconds,
 * so a specification or translation regression is caught before a prover run.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'
import fc from 'fast-check'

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
      fc.property(selectionScenario, ({ lengths, ranking, budget }) => {
        assert.deepEqual(selectWithinBudget(lengths, ranking, budget), oracle(lengths, ranking, budget))
      }),
      { numRuns: 500 },
    )
  })

  test('returns a prefix of the ranking whose lengths fit the budget', () => {
    fc.assert(
      fc.property(selectionScenario, ({ lengths, ranking, budget }) => {
        const selected = selectWithinBudget(lengths, ranking, budget)
        assert.deepEqual(selected, ranking.slice(0, selected.length))
        assert.ok(selectedLength(lengths, ranking, selected.length) <= budget)
      }),
      { numRuns: 500 },
    )
  })

  test('is maximal: one more ranked entry would exceed the budget', () => {
    fc.assert(
      fc.property(selectionScenario, ({ lengths, ranking, budget }) => {
        const selected = selectWithinBudget(lengths, ranking, budget)
        if (selected.length === ranking.length) return
        const nextLength = lengths[ranking[selected.length]]
        assert.ok(selectedLength(lengths, ranking, selected.length) + nextLength > budget)
      }),
      { numRuns: 500 },
    )
  })

  test('the corpus exercises full, partial, and empty selections', () => {
    const counts = { full: 0, partial: 0, empty: 0 }
    fc.assert(
      fc.property(coverageScenario, ({ lengths, ranking, budget }) => {
        const selected = selectWithinBudget(lengths, ranking, budget)
        if (selected.length === ranking.length) counts.full += 1
        else if (selected.length === 0) counts.empty += 1
        else counts.partial += 1
      }),
      { numRuns: 300, seed: 20_261_201 },
    )
    const total = counts.full + counts.partial + counts.empty
    assert.ok(counts.full / total > 0.1, `full selections too rare: ${counts.full}/${total}`)
    assert.ok(counts.partial / total > 0.1, `partial selections too rare: ${counts.partial}/${total}`)
    assert.ok(counts.empty / total > 0.1, `empty selections too rare: ${counts.empty}/${total}`)
  })
})
