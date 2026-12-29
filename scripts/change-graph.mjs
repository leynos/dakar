/**
 * Run the optional CodeGraph adapter in isolation and bound its evidence.
 *
 * @module
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { remaining, snapshots } from './change-snapshots.mjs'
import { relationScore } from '../src/workflows/dakar-review/relations.ts'

function provider(adapter, dir, trees, deadline) {
  const args = [
    '--as=2147483648', '--', '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', process.execPath, '/node', '--ro-bind', adapter, '/adapter', '--dev', '/dev', '--proc', '/proc',
    '--ro-bind', path.join(dir, 'base'), '/base', '--ro-bind', path.join(dir, 'head'), '/head',
    '--chdir', '/adapter', '/node', '--max-old-space-size=512', '/adapter/index.mjs',
  ]
  const result = spawnSync('/usr/bin/prlimit', args, {
    env: { HOME: '/nonexistent', PATH: '/nonexistent', LANG: 'C' },
    timeout: remaining(deadline), killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    input: JSON.stringify({ base: trees.base.input, head: trees.head.input }), encoding: 'utf8',
  })
  if (result.error?.code === 'ETIMEDOUT') throw new Error('deadline')
  if (result.status !== 0) throw new Error('provider')
  return JSON.parse(result.stdout)
}

function byteCompare(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

function rank(a, b) {
  return relationScore(b.relation) - relationScore(a.relation) || Number(b.side === 'head') - Number(a.side === 'head') ||
    byteCompare(a.from, b.from) || byteCompare(a.to, b.to) || a.a - b.a || a.b - b.b
}

/** Resolve both aliases of changed paths to the same index before deduplication. */
function select(trees, observations) {
  const aliases = { head: new Map(), base: new Map() }
  for (const [index, row] of trees.paths.entries()) {
    for (const side of ['head', 'base']) {
      if (row[side]) aliases[side].set(row[side], index)
    }
  }
  const pairs = new Map()
  const degree = new Map()
  for (const { side, from, to, a, b, relation } of observations.toSorted(rank)) {
    const counts = trees[side]?.counts
    if (!counts || !relationScore(relation) || !counts.has(from) || !counts.has(to)) throw new Error('location')
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1 || a > counts.get(from) || b > counts.get(to)) continue
    const left = aliases[side].get(from) ?? from
    const right = aliases[side].get(to) ?? to
    if (left === right || (!Number.isInteger(left) && !Number.isInteger(right))) continue
    const key = JSON.stringify([left, right].toSorted((x, y) => byteCompare(JSON.stringify(x), JSON.stringify(y))))
    if (pairs.has(key)) continue
    pairs.set(key, { left, right, a, b, side, relation })
    for (const id of [left, right]) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  const chosen = []
  const used = new Map()
  for (const edge of pairs.values()) {
    const endpoints = [edge.left, edge.right]
    if (edge.relation === 'import' && endpoints.some((id) => degree.get(id) > 8)) continue
    const owners = endpoints.filter((id) => Number.isInteger(id))
    if (owners.every((id) => used.get(id) >= 8)) continue
    for (const id of owners) used.set(id, (used.get(id) ?? 0) + 1)
    chosen.push(edge)
  }
  return chosen
}

/** Construct a compact, range-bound packet with only validated locations.
 *
 * @internal
 */
export function graphPacket(mode, prepared, trees, result) {
  const paths = [...trees.paths]
  const edges = []
  const extra = new Map()
  let bytes = Buffer.byteLength(JSON.stringify(paths)) + 1024
  if (bytes > 262_144) throw new Error('oversize')
  for (const { left, right, ...location } of select(trees, result.edges)) {
    const edge = { ...location, from: left, to: right }
    const name = [left, right].find((value) => !Number.isInteger(value))
    if (name !== undefined) {
      if (!extra.has(name)) {
        if (extra.size >= 512) continue
        const row = { base: trees.base.counts.has(name) ? name : '', head: trees.head.counts.has(name) ? name : '' }
        const cost = Buffer.byteLength(JSON.stringify(row)) + 1
        if (bytes + cost + 128 > 262_144) break
        bytes += cost
        extra.set(name, paths.length)
        paths.push(row)
      }
      if (left === name) edge.from = extra.get(name)
      else edge.to = extra.get(name)
    }
    bytes += Buffer.byteLength(JSON.stringify(edge)) + 1
    if (bytes > 262_144) break
    edges.push(edge)
    if (edges.length === 2048) break
  }
  const provenance = {
    provider: 'codegraph-core', version: '3.16.0', native: result.native,
    partial: trees.partial, excluded: trees.excluded, unresolved: result.unresolved,
    omitted: result.omitted + result.edges.length - edges.length,
  }
  return { version: 1, mode, reviewBase: prepared.reviewBase, headCommit: prepared.headCommit, paths, edges, provenance }
}

/** Gather graph data before checkout warm-up, failing back to the path route. */
export function prepareChangeGraph(root, packageRoot, args, skip) {
  const { changeDistribution: mode, prepared } = args
  if (!mode || mode === 'path') return 0
  const started = performance.now()
  const deadline = started + 10_000
  let dir
  try {
    if (skip) throw new Error('skipped')
    const adapter = path.join(packageRoot, 'adapters/codegraph')
    if (!existsSync(path.join(adapter, 'node_modules/@lzehrung/codegraph-core'))) throw new Error('uninstalled')
    if (!existsSync('/usr/bin/bwrap') || !existsSync('/usr/bin/prlimit')) throw new Error('isolation')
    if (prepared.changedFiles.length > 1280) throw new Error('oversize')
    dir = mkdtempSync(path.join(tmpdir(), 'dakar-graph-'))
    const trees = snapshots(root, dir, prepared, deadline)
    const result = provider(adapter, dir, trees, deadline)
    prepared.changeGraph = graphPacket(mode, prepared, trees, result)
  } catch (error) {
    const reasons = new Set(['deadline', 'oversize', 'uninstalled', 'isolation', 'provider', 'skipped', 'alias'])
    prepared.graphFallback = reasons.has(error.message) ? error.message : 'invalid'
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  prepared.graphMillis = Math.ceil(performance.now() - started)
  return prepared.graphMillis
}

/** Use ODW file transport so graph packets cannot exceed per-argument OS limits. */
export function writeGraphArgs(args) {
  if (!args.prepared?.changeGraph) return
  let dir
  try {
    dir = mkdtempSync(path.join(tmpdir(), 'dakar-args-'))
    writeFileSync(path.join(dir, 'input.json'), JSON.stringify(args), { flag: 'wx', mode: 0o600 })
    return dir
  } catch {
    if (dir) rmSync(dir, { recursive: true, force: true })
    delete args.prepared.changeGraph
    args.prepared.graphFallback = 'transport'
  }
}
