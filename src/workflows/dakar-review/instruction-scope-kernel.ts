/**
 * Pure kernel for instruction-file applicability and budget selection.
 *
 * ADR 0004 defines the instruction-scope contract. This module holds only the
 * arithmetic that decides which instruction files apply to a path and which of
 * them fit an instruction budget. It has no imports, no file system access, no
 * clock, and no randomness, which keeps it usable from both the CLI host and
 * the ODW workflow and lets LemmaScript prove it exhaustively.
 *
 * The `//@` comments are LemmaScript specifications. They are ordinary
 * comments at runtime and are checked by `make proofs` against the generated
 * Dafny model.
 *
 * @module
 */

/**
 * Sum of the lengths selected by the first `count` entries of `ranking`.
 *
 * This specification helper exists so the budget postconditions can name the
 * running total directly; it is not part of the public kernel surface.
 *
 * @param lengths - Per-file lengths indexed by the values in `ranking`.
 * @param ranking - Indices into `lengths`, nearest first.
 * @param count - Number of ranked entries to sum, from zero to `ranking.length`.
 * @returns The summed length of the first `count` ranked entries.
 */
//@ verify
//@ pure
function prefixLengthSum(lengths: readonly number[], ranking: readonly number[], count: number): number {
  //@ requires count >= 0 && count <= ranking.length
  //@ requires forall(j: nat, j < ranking.length ==> ranking[j] >= 0 && ranking[j] < lengths.length)
  //@ requires forall(j: nat, j < ranking.length ==> lengths[ranking[j]] >= 0)
  //@ decreases count
  //@ ensures \result >= 0
  if (count === 0) return 0
  return lengths[ranking[count - 1]!]! + prefixLengthSum(lengths, ranking, count - 1)
}

/**
 * Test whether one segment sequence is a prefix of another.
 *
 * Segments are compared whole, so `['packages', 'api']` is not a prefix of
 * `['packages', 'api-client']`. The empty sequence is a prefix of every
 * sequence, which makes the repository root an ancestor of every path.
 *
 * @param prefix - Candidate ancestor segments.
 * @param path - Segments to test against, normally a directory or a path.
 * @returns True when `path` starts with exactly the segments of `prefix`.
 */
//@ verify
export function isSegmentPrefix(prefix: readonly string[], path: readonly string[]): boolean {
  //@ ensures \result <==> (prefix.length <= path.length && forall(k: nat, k < prefix.length ==> prefix[k] === path[k]))
  let index = 0
  while (index < prefix.length) {
    //@ invariant 0 <= index && index <= prefix.length && index <= path.length
    //@ invariant forall(k: nat, k < index ==> prefix[k] === path[k])
    //@ decreases prefix.length - index
    if (index >= path.length) return false
    if (prefix[index] !== path[index]) return false
    index += 1
  }
  return true
}

/**
 * Indices of the catalogued directories that are segment-wise ancestors of a
 * parent directory, ordered by ascending directory depth.
 *
 * The catalogue must contain pairwise distinct directories, which is exactly
 * what a tree listing per directory guarantees. Two distinct prefixes of the
 * same sequence can never have the same length, so the ascending-depth result
 * has no duplicates and its last index is the nearest ancestor.
 *
 * @param directories - Catalogue directories, in any order; root is `[]`.
 * @param parent - Parent-directory segments of the path being resolved.
 * @returns Applicable catalogue indices from the root outwards.
 */
//@ verify
export function applicableIndices(directories: readonly (readonly string[])[], parent: readonly string[]): number[] {
  //@ requires forall(i: nat, forall(j: nat, i < directories.length && j < directories.length && i !== j && directories[i].length <= parent.length && forall(k: nat, k < directories[i].length ==> directories[i][k] === parent[k]) && directories[j].length <= parent.length && forall(k: nat, k < directories[j].length ==> directories[j][k] === parent[k]) ==> directories[i].length !== directories[j].length))
  //@ ensures forall(j: nat, j < \result.length ==> \result[j] >= 0 && \result[j] < directories.length)
  //@ ensures forall(j: nat, j < \result.length ==> directories[\result[j]].length <= parent.length && forall(k: nat, k < directories[\result[j]].length ==> directories[\result[j]][k] === parent[k]))
  //@ ensures forall(i: nat, i < directories.length && directories[i].length <= parent.length && forall(k: nat, k < directories[i].length ==> directories[i][k] === parent[k]) ==> exists(j: nat, j < \result.length && \result[j] === i))
  //@ ensures forall(j: nat, j + 1 < \result.length ==> directories[\result[j]].length < directories[\result[j + 1]].length)
  const result: number[] = []
  let depth = 0
  while (depth <= parent.length) {
    //@ invariant 0 <= depth && depth <= parent.length + 1
    //@ invariant forall(j: nat, j < result.length ==> result[j] >= 0 && result[j] < directories.length)
    //@ invariant forall(j: nat, j < result.length ==> directories[result[j]].length <= parent.length && forall(k: nat, k < directories[result[j]].length ==> directories[result[j]][k] === parent[k]))
    //@ invariant forall(j: nat, j < result.length ==> directories[result[j]].length < depth)
    //@ invariant forall(i: nat, i < directories.length && directories[i].length <= parent.length && forall(k: nat, k < directories[i].length ==> directories[i][k] === parent[k]) && directories[i].length < depth ==> i in result)
    //@ invariant forall(j: nat, j + 1 < result.length ==> directories[result[j]].length < directories[result[j + 1]].length)
    //@ decreases parent.length + 1 - depth
    let index = 0
    while (index < directories.length) {
      //@ invariant 0 <= index && index <= directories.length
      //@ invariant forall(j: nat, j < result.length ==> result[j] >= 0 && result[j] < directories.length)
      //@ invariant forall(j: nat, j < result.length ==> directories[result[j]].length <= parent.length && forall(k: nat, k < directories[result[j]].length ==> directories[result[j]][k] === parent[k]))
      //@ invariant forall(j: nat, j < result.length ==> directories[result[j]].length < depth || (directories[result[j]].length === depth && result[j] < index))
      //@ invariant forall(i: nat, i < directories.length && directories[i].length <= parent.length && forall(k: nat, k < directories[i].length ==> directories[i][k] === parent[k]) && (directories[i].length < depth || (directories[i].length === depth && i < index)) ==> i in result)
      //@ invariant forall(j: nat, j + 1 < result.length ==> directories[result[j]].length < directories[result[j + 1]].length)
      //@ decreases directories.length - index
      const directory = directories[index]!
      if (directory.length === depth && isSegmentPrefix(directory, parent)) {
        result.push(index)
      }
      index += 1
    }
    depth += 1
  }
  return result
}

/**
 * Select the longest prefix of a priority ranking whose lengths fit a budget.
 *
 * Selection stops at the first ranked entry that does not fit. Skipping a
 * non-fitting entry and continuing is forbidden: for a nearest-first ranking
 * that would keep a farther instruction file while dropping a nearer one whose
 * guidance it was meant to override. The result is therefore a contiguous run
 * of the nearest files.
 *
 * @param lengths - Non-negative per-file lengths indexed by `ranking` values.
 * @param ranking - Distinct indices into `lengths`, nearest first.
 * @param budget - Non-negative total length the selection may use.
 * @returns The selected indices, as a prefix of `ranking`.
 */
//@ verify
export function selectWithinBudget(lengths: readonly number[], ranking: readonly number[], budget: number): number[] {
  //@ requires budget >= 0
  //@ requires forall(j: nat, j < ranking.length ==> ranking[j] >= 0 && ranking[j] < lengths.length)
  //@ requires forall(i: nat, i < lengths.length ==> lengths[i] >= 0)
  //@ ensures \result.length <= ranking.length
  //@ ensures forall(j: nat, j < \result.length ==> \result[j] === ranking[j])
  //@ ensures prefixLengthSum(lengths, ranking, \result.length) <= budget
  //@ ensures \result.length < ranking.length ==> prefixLengthSum(lengths, ranking, \result.length + 1) > budget
  const result: number[] = []
  let total = 0
  let index = 0
  while (index < ranking.length) {
    //@ invariant 0 <= index && index <= ranking.length
    //@ invariant result.length === index
    //@ invariant forall(j: nat, j < result.length ==> result[j] === ranking[j])
    //@ invariant total === prefixLengthSum(lengths, ranking, index)
    //@ invariant total <= budget
    //@ decreases ranking.length - index
    const length = lengths[ranking[index]!]!
    if (total + length > budget) break
    result.push(ranking[index]!)
    total += length
    index += 1
  }
  return result
}
