/**
 * Table tests for the proved instruction-scope kernel.
 *
 * The kernel is also proved with LemmaScript and property-tested with
 * `fast-check`; these cases pin the concrete examples that the design document
 * and ADR 0004 use, so a regression is legible without reading a proof.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { describe, test } from 'bun:test'

import {
  applicableIndices,
  isSegmentPrefix,
  selectWithinBudget,
} from '../src/workflows/dakar-review/instruction-scope-kernel.ts'

describe('isSegmentPrefix', () => {
  test('the empty prefix applies to every path', () => {
    assert.equal(isSegmentPrefix([], []), true)
    assert.equal(isSegmentPrefix([], ['packages', 'api', 'src', 'routes.ts']), true)
  })

  test('a whole-segment prefix applies', () => {
    assert.equal(isSegmentPrefix(['packages'], ['packages', 'api', 'src']), true)
    assert.equal(isSegmentPrefix(['packages', 'api'], ['packages', 'api', 'src']), true)
  })

  test('equal sequences are prefixes of each other', () => {
    assert.equal(isSegmentPrefix(['packages', 'api'], ['packages', 'api']), true)
  })

  test('a longer prefix does not apply', () => {
    assert.equal(isSegmentPrefix(['packages', 'api'], ['packages']), false)
  })

  test('a shared textual prefix is not a segment prefix', () => {
    assert.equal(isSegmentPrefix(['packages', 'api'], ['packages', 'api-client', 'index.ts']), false)
    assert.equal(isSegmentPrefix(['a'], ['ab', 'c']), false)
  })

  test('a differing segment does not apply', () => {
    assert.equal(isSegmentPrefix(['packages', 'web'], ['packages', 'api', 'src']), false)
  })

  test('case differences are significant', () => {
    assert.equal(isSegmentPrefix(['Packages'], ['packages', 'api']), false)
  })
})

describe('applicableIndices', () => {
  const root = []
  const packages = ['packages']
  const packagesApi = ['packages', 'api']
  const packagesApiSrc = ['packages', 'api', 'src']
  const packagesWeb = ['packages', 'web']

  test('an empty catalogue yields no indices', () => {
    assert.deepEqual(applicableIndices([], ['packages', 'api', 'src']), [])
  })

  test('the root applies to every path', () => {
    assert.deepEqual(applicableIndices([root], ['packages', 'api', 'src']), [0])
    assert.deepEqual(applicableIndices([root], []), [0])
  })

  test('ancestors form an ascending-depth chain regardless of input order', () => {
    const catalogue = [packagesApiSrc, packages, packagesApi, root]
    assert.deepEqual(applicableIndices(catalogue, ['packages', 'api', 'src', 'routes.ts']), [3, 1, 2, 0])
  })

  test('a near-miss sibling does not apply', () => {
    const catalogue = [root, packagesApi]
    assert.deepEqual(applicableIndices(catalogue, ['packages', 'api-client', 'index.ts']), [0])
  })

  test('equal-depth siblings cannot both apply', () => {
    const catalogue = [packagesApi, packagesWeb]
    assert.deepEqual(applicableIndices(catalogue, ['packages', 'api', 'src']), [0])
  })

  test('an unrelated catalogue directory does not apply', () => {
    assert.deepEqual(applicableIndices([packagesWeb], ['packages', 'api']), [])
  })
})

describe('selectWithinBudget', () => {
  test('an empty ranking selects nothing', () => {
    assert.deepEqual(selectWithinBudget([], [], 10), [])
  })

  test('a zero budget keeps zero-length entries only', () => {
    assert.deepEqual(selectWithinBudget([0, 1], [0, 1], 0), [0])
    assert.deepEqual(selectWithinBudget([1], [0], 0), [])
  })

  test('a budget exactly equal to a length keeps that entry', () => {
    assert.deepEqual(selectWithinBudget([42, 42], [0, 1], 42), [0])
    assert.deepEqual(selectWithinBudget([21, 21], [0, 1], 42), [0, 1])
  })

  test('selection stops at the first entry that does not fit', () => {
    assert.deepEqual(selectWithinBudget([1, 5, 23, 24], [3, 2, 1, 0], 48), [3, 2])
  })

  test('nothing is dropped when every entry fits', () => {
    assert.deepEqual(selectWithinBudget([1, 2, 3], [2, 1, 0], 6), [2, 1, 0])
  })

  test('everything is dropped when the first entry alone exceeds the budget', () => {
    assert.deepEqual(selectWithinBudget([9, 1], [0, 1], 8), [])
  })

  test('lengths are indexed through the ranking values', () => {
    assert.deepEqual(selectWithinBudget([100, 2, 3], [2, 1], 5), [2, 1])
    assert.deepEqual(selectWithinBudget([100, 2, 3], [2, 1], 4), [2])
  })
})
