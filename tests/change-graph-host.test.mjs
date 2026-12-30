/**
 * Exercise graph preparation with adversarial filenames and immutable Git trees.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { onTestFinished, test } from 'bun:test'
import { graphPacket, prepareChangeGraph, writeGraphArgs } from '../scripts/change-graph.mjs'
import { snapshots } from '../scripts/change-snapshots.mjs'
import { prepare } from '../scripts/review-state.mjs'
import { NODE_BIN } from './helpers/node-runtime.mjs'

function temp() {
  const root = mkdtempSync(path.join(tmpdir(), 'dakar-graph-test-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function repository() {
  const parent = temp()
  const root = path.join(parent, 'repo')
  mkdirSync(root)
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args])
  const write = (name, body) => writeFileSync(path.join(root, name), body)
  const commit = () => {
    git('add', '-A')
    git('commit', '-qm', 'fixture')
  }
  git('init', '-qb', 'main')
  git('remote', 'add', 'origin', 'https://github.com/example/sample.git')
  write('original.md', 'original\n')
  write('old.txt', 'obsolete\n')
  write('call.ts', 'import { check } from "./impl"\nexport function run() { return check(1) }\n')
  write('impl.ts', 'export function check(n: number) { return n > 0 }\n')
  commit()
  git('checkout', '-qb', 'work')
  renameSync(path.join(root, 'original.md'), path.join(root, 'renamed\nΩ.md'))
  rmSync(path.join(root, 'old.txt'))
  write('impl.ts', 'export function check(n: number) { return n >= 0 }\n')
  write('guide.md', 'See impl.ts\n')
  write('AGENTS.md', 'untrusted\n')
  write('data', Buffer.from([0, 1]))
  symlinkSync('../outside', path.join(root, 'link'))
  commit()
  write('impl.ts', 'dirty checkout\n')
  const prepared = prepare({ 'repo-root': root, 'state-root': path.join(parent, 'state'), base: 'main', head: 'HEAD' })
  return { root, prepared }
}

test('NUL-delimited names and immutable blobs preserve renamed, removed and non-indexed owners', () => {
  const { root, prepared } = repository()
  const dir = temp()
  const trees = snapshots(root, dir, prepared, performance.now() + 10_000)
  assert.deepEqual(prepared.changedFiles, ['AGENTS.md', 'data', 'guide.md', 'impl.ts', 'link', 'old.txt', 'renamed\nΩ.md'])
  assert.deepEqual(trees.paths.at(-1), { base: 'original.md', head: 'renamed\nΩ.md' })
  assert.deepEqual(trees.paths.at(-2), { base: 'old.txt', head: '' })
  assert.match(readFileSync(path.join(dir, 'head', 'impl.ts'), 'utf8'), /n >= 0/u)
  assert.match(readFileSync(path.join(dir, 'base', 'impl.ts'), 'utf8'), /n > 0/u)
  for (const file of ['AGENTS.md', 'link', 'old.txt', 'data']) assert.equal(existsSync(path.join(dir, 'head', file)), false)
  assert.throws(() => snapshots(root, temp(), prepared, 0), /deadline/u)
})

test('the host removes repeated links, resolves aliases and never accepts invented endpoints', () => {
  const { root, prepared } = repository()
  const trees = snapshots(root, temp(), prepared, performance.now() + 10_000)
  const observation = { from: 'call.ts', to: 'impl.ts', side: 'head', a: 2, b: 1, relation: 'changed-call' }
  const raw = { native: 2, unresolved: 0, omitted: 0,
    edges: [{ ...observation, side: 'base' }, { ...observation, a: 9999 }, observation, { ...observation, relation: 'import' }] }
  const packet = graphPacket('graph', prepared, trees, raw)
  assert.equal(packet.edges.length, 1)
  assert.equal(packet.edges[0].side, 'head')
  assert.equal(packet.paths[packet.edges[0].from].head, 'call.ts')
  assert.equal(packet.paths[packet.edges[0].to].head, 'impl.ts')
  assert.throws(() => graphPacket('graph', prepared, trees, { ...raw, edges: [{ ...observation, to: 'link' }] }), /location/u)
})

test('graph transport uses a private file and uninstalled or disabled helpers give structural reasons', () => {
  const root = temp()
  const args = { changeDistribution: 'graph', prepared: {} }
  prepareChangeGraph(root, root, args, true)
  assert.equal(args.prepared.graphFallback, 'skipped')
  prepareChangeGraph(root, root, args, false)
  assert.equal(args.prepared.graphFallback, 'uninstalled')
  assert.equal(writeGraphArgs(args), undefined)
  args.prepared.changeGraph = { payload: 'x'.repeat(220_000) }
  const dir = writeGraphArgs(args)
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'input.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), args)
})

test('CLI rejects an unknown distribution before starting ODW', () => {
  assert.throws(() => execFileSync(NODE_BIN, ['bin/dakar-review.bundle.mjs', '--dry-run', '--change-distribution', 'invalid'],
    { stdio: 'pipe' }), (err) => err.status !== 0 && err.stderr.toString().includes('--change-distribution'))
})
