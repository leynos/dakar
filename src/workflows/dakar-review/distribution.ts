/**
 * Refine an admitted file partition using bounded, range-bound evidence.
 * Only owner swaps can change membership. Pointers confer no reporting rights.
 *
 * @module
 */
import * as z from 'zod'
import { relationScore } from './relations.ts'
import type { PreparedReview, ReviewTask } from './types.ts'

const count = z.number().int().nonnegative()
const location = z.number().int().positive()
const pathSchema = z.strictObject({ head: z.string(), base: z.string() })
const edgeSchema = z.strictObject({
  side: z.enum(['base', 'head']), from: count, to: count, a: location, b: location,
  relation: z.enum(['changed-call', 'changed-reference', 'literal-link', 'import']),
})
const packetSchema = z.strictObject({
  version: z.literal(1),
  mode: z.enum(['graph', 'context']),
  reviewBase: z.string(), headCommit: z.string(),
  paths: z.array(pathSchema).max(1792),
  edges: z.array(edgeSchema).max(2048),
  provenance: z.strictObject({
    provider: z.literal('codegraph-core'), version: z.literal('3.16.0'), native: count,
    partial: z.boolean(), excluded: count, unresolved: count, omitted: count,
  }),
})
type Graph = z.infer<typeof packetSchema>
type Edge = Graph['edges'][number]

function safePath(file: string): boolean {
  return !(/^(?:[a-z]:|[/\\])|[\\\0]/iu.test(file) || file.split('/').some((part) => ['', '.', '..', '.git'].includes(part)))
}

function pair(a: number, b: number): number {
  return Math.min(a, b) * 2048 + Math.max(a, b)
}

function validPaths(paths: Graph['paths'], files: string[]): boolean {
  if (paths.length < files.length || paths.length > files.length + 512) return false
  const seen = { head: new Set<string>(), base: new Set<string>() }
  for (const [i, row] of paths.entries()) {
    if (!(row.head || row.base) || (i < files.length && (row.head || row.base) !== files[i])) return false
    for (const side of ['head', 'base'] as const) {
      const file = row[side]
      if (!file) continue
      if (!safePath(file) || seen[side].has(file)) return false
      seen[side].add(file)
    }
  }
  return true
}

function validEdges(graph: Graph, size: number): boolean {
  const seen = new Set<number>()
  for (const { from, to, side } of graph.edges) {
    if (from === to || Math.min(from, to) >= size) return false
    for (const id of [from, to]) {
      const file = graph.paths[id]?.[side]
      if (!file || /(?:^|\/)AGENTS\.md$/iu.test(file)) return false
    }
    const id = pair(from, to)
    if (seen.has(id)) return false
    seen.add(id)
  }
  return true
}

function readGraph(prepared: PreparedReview, mode: string): Graph | undefined {
  const files = prepared.changedFiles ?? []
  const result = packetSchema.safeParse(prepared.changeGraph)
  if (!result.success) return
  const graph = result.data
  if (graph.mode !== mode || graph.headCommit !== prepared.headCommit || graph.reviewBase !== prepared.reviewBase) return
  const encoded = JSON.stringify(graph)
  if (encoded.length > 262_144 || encodeURIComponent(encoded).replaceAll(/%../gu, '.').length > 262_144) return
  if (validPaths(graph.paths, files) && validEdges(graph, files.length)) return graph
}

interface Partition {
  groups: number[][]
  owner: Map<number, number>
  weights: Map<number, number>
}

function partition(packs: ReviewTask[], files: string[], edges: Edge[]): Partition {
  const index = new Map(files.map((file, i) => [file, i]))
  const groups = packs.map((pack) => pack.files.map((file) => index.get(file) ?? -1))
  const owner = new Map<number, number>()
  for (const [i, group] of groups.entries()) {
    for (const file of group) owner.set(file, i)
  }
  const weights = new Map(edges.map((edge) => [pair(edge.from, edge.to), relationScore(edge.relation)]))
  return { groups, owner, weights }
}

function cut(state: Partition, edges: Edge[]): number {
  let total = 0
  for (const { from, to, relation } of edges) {
    if (state.owner.has(from) && state.owner.has(to) && state.owner.get(from) !== state.owner.get(to)) total += relationScore(relation)
  }
  return total
}

/** Compute a single shard's change in internal weight, excluding the displaced peer. */
function gain(state: Partition, group: number[], entering: number, leaving: number): number {
  let total = 0
  for (const peer of group) {
    if (peer === leaving) continue
    total += (state.weights.get(pair(entering, peer)) ?? 0) - (state.weights.get(pair(leaving, peer)) ?? 0)
  }
  return total
}

function exchange(state: Partition, edge: Edge, packs: ReviewTask[]): boolean {
  const left = state.owner.get(edge.from)
  const right = state.owner.get(edge.to)
  if (left === undefined || right === undefined || left === right || packs[left]?.kind !== packs[right]?.kind) return false
  const choices = []
  for (const [x, anchor, i, j] of [[edge.from, edge.to, left, right], [edge.to, edge.from, right, left]] as const) {
    const here = state.groups[i] ?? []
    const there = state.groups[j] ?? []
    for (const y of there) {
      if (y === anchor) continue
      const score = gain(state, here, y, x) + gain(state, there, x, y)
      if (score > 0) choices.push({ score, i, j, x, y, here, there })
    }
  }
  const best = choices.toSorted((a, b) => b.score - a.score || a.x - b.x || a.y - b.y)[0]
  if (!best) return false
  const { i, j, x, y, here, there } = best
  here[here.indexOf(x)] = y
  there[there.indexOf(y)] = x
  state.owner.set(x, j)
  state.owner.set(y, i)
  return true
}

function refine(state: Partition, packs: ReviewTask[], edges: Edge[]): number {
  let swaps = 0
  const ordered = edges.toSorted((a, b) => relationScore(b.relation) - relationScore(a.relation) ||
    pair(a.from, a.to) - pair(b.from, b.to))
  for (let pass = 0; pass < 2; pass++) {
    const previous = swaps
    for (const edge of ordered) {
      if (exchange(state, edge, packs)) swaps++
    }
    if (swaps === previous) break
  }
  return swaps
}

function pointers(graph: Graph, group: number[], allowance: number): string[] {
  const queues = group.map((id) => graph.edges.filter(({ from, to, relation }) =>
    relationScore(relation) >= 3 && (from === id || to === id) && !(group.includes(to) && group.includes(from)))
    .toSorted((a, b) => relationScore(b.relation) - relationScore(a.relation) || pair(a.from, a.to) - pair(b.from, b.to)))
  const lines: string[] = []
  const used = new Set<number>()
  let chars = 0
  for (let pass = 0; pass < 2; pass++) {
    for (const queue of queues) {
      for (const edge of queue) {
        const { from, to, side, relation, a, b } = edge
        const other = group.includes(from) ? to : from
        if (used.has(other)) continue
        const line = JSON.stringify({ side, relation, from: graph.paths[from]?.[side], line: a, to: graph.paths[to]?.[side], targetLine: b })
        if (chars + line.length + 1 > allowance) continue
        lines.push(line)
        chars += line.length + 1
        used.add(other)
        if (lines.length === 2) return lines
        break
      }
    }
  }
  return lines
}

/** Plan bounded exchanges and read-only evidence while preserving every owner slot.
 *
 * @internal
 */
export function distributeChanges(prepared: PreparedReview, packs: ReviewTask[], mode: string, tokens: number) {
  if (mode === 'path') return
  const files = prepared.changedFiles ?? []
  const graph = readGraph(prepared, mode)
  if (!graph) return
  const state = partition(packs, files, graph.edges)
  const before = cut(state, graph.edges)
  const swaps = mode === 'graph' ? refine(state, packs, graph.edges) : 0
  const after = cut(state, graph.edges)
  const ids = state.groups.flat().toSorted((a, b) => a - b)
  if (after > before || ids.length !== files.length || ids.some((id, i) => id !== i)) return
  const allowance = Math.floor(Math.min(800, tokens / 10) * 4) - 128
  const refined = packs.map((pack, i) => {
    const group = (state.groups[i] ?? []).toSorted((a, b) => a - b)
    return { ...pack, files: group.map((index) => files[index] ?? ''), pointers: pointers(graph, group, allowance) }
  })
  const metrics = { ...graph.provenance, edges: graph.edges.length, swaps, before, after, pointers: refined.flatMap((pack) => pack.pointers).length }
  return { packs: refined, metrics }
}

/** Check the complete set of zero-based owner indices reported by a graph finder. */
export function covered(indices: readonly number[] | undefined, length: number): boolean {
  return indices?.length === length && indices.toSorted((a, b) => a - b).every((id, i) => id === i)
}
