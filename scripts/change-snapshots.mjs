/**
 * Materialize regular Git blobs for a bounded, immutable change graph.
 *
 * @module
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { gitEnvironment } from './git-process.mjs'

const maxTreeBytes = 64 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Host operations share a deadline, including Git batch reads. */
export function remaining(deadline) {
  const millis = Math.ceil(deadline - performance.now())
  if (millis <= 0) throw new Error('deadline')
  return millis
}

function reader(root, deadline) {
  const env = { ...gitEnvironment(), GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' }
  return (args, input) => execFileSync('git', ['-C', root, '--literal-pathspecs', ...args], {
    input, env, maxBuffer: maxTreeBytes + 1024 * 1024, timeout: remaining(deadline), killSignal: 'SIGKILL',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function names(buffer) {
  const values = decoder.decode(buffer).split('\0')
  if (values.pop() !== '') throw new Error('truncated')
  return values
}

/** Decode the same Git rename pairs as the ownership table. */
function aliases(git, prepared) {
  const list = names(git(['diff', '--no-relative', '--name-status', '-z', '-M', prepared.reviewBase, prepared.headCommit]))
  const rows = new Map()
  for (let i = 0; i < list.length;) {
    const status = list[i++]
    const old = list[i++]
    const current = /^[RC]/u.test(status) ? list[i++] : old
    if (!current || rows.has(current)) throw new Error('ambiguous')
    const base = /^[AC]/u.test(status) ? '' : old
    rows.set(current, { base, head: status === 'D' ? '' : current })
  }
  if (rows.size !== prepared.changedFiles.length || prepared.changedFiles.some((file) => !rows.has(file))) throw new Error('alias')
  return prepared.changedFiles.map((file) => rows.get(file))
}

function changedLines(git, prepared, rows) {
  const spans = { base: new Map(), head: new Map() }
  for (const { base, head } of rows) {
    const output = git(['diff', '--no-relative', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '-U0',
      prepared.reviewBase, prepared.headCommit, '--', ...new Set([base, head].filter(Boolean))]).toString()
    const before = []
    const after = []
    for (const match of output.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu)) {
      if (match[2] !== '0') before.push([Number(match[1]), Number(match[1]) + Number(match[2] ?? 1)])
      if (match[4] !== '0') after.push([Number(match[3]), Number(match[3]) + Number(match[4] ?? 1)])
    }
    if (base) spans.base.set(base, before)
    if (head) spans.head.set(head, after)
  }
  return spans
}

function tree(git, revision) {
  const rows = []
  for (const item of names(git(['ls-tree', '-rlz', revision]))) {
    const match = /^100(?:644|755) blob ([\da-f]+) +(\d+)\t(.+)$/su.exec(item)
    if (!match) continue
    const file = match[3]
    if (file.split('/').some((part) => ['', '.', '..', '.git', 'AGENTS.md'].includes(part))) continue
    rows.push({ id: match[1], size: Number(match[2]), file })
  }
  return rows
}

function tooLarge(rows) {
  if (rows.length > 5000) return true
  let total = 0
  for (const row of rows) total += row.size
  return total > maxTreeBytes
}

function writeTree(git, root, entries, changes, deadline) {
  mkdirSync(root)
  const counts = new Map()
  if (entries.length > 0) {
    const data = git(['cat-file', '--batch'], entries.map(({ id }) => id).join('\n') + '\n')
    let offset = 0
    for (const { id, file, size } of entries) {
      remaining(deadline)
      const end = data.indexOf(10, offset)
      if (end === -1 || data.toString('ascii', offset, end) !== id + ' blob ' + size) throw new Error('blob')
      const body = data.subarray(end + 1, end + 1 + size)
      offset = end + size + 2
      if (body.length !== size || data[offset - 1] !== 10) throw new Error('truncated')
      if (body.includes(0) || size === 0) continue
      const destination = path.join(root, file)
      mkdirSync(path.dirname(destination), { recursive: true })
      writeFileSync(destination, body, { flag: 'wx', mode: 0o600 })
      let lines = 1
      for (let i = body.indexOf(10); i !== -1 && i + 1 < body.length; i = body.indexOf(10, i + 1)) lines++
      counts.set(file, lines)
    }
  }
  return { counts, input: { files: [...counts.keys()], changes: [...changes].filter(([file]) => counts.has(file)) } }
}

/** Build the helper input and retain independent manifest and line-count checks.
 *
 * @internal
 */
export function snapshots(root, dir, prepared, deadline) {
  const git = reader(root, deadline)
  const paths = aliases(git, prepared)
  const spans = changedLines(git, prepared, paths)
  const raw = { head: tree(git, prepared.headCommit), base: tree(git, prepared.reviewBase) }
  const eligible = (side) => raw[side].filter(({ size }) => size <= 1024 * 1024)
  const partial = ['base', 'head'].some((side) => eligible(side).length > 128 || tooLarge(eligible(side)))
  function snapshot(side) {
    const selected = eligible(side).filter(({ file }) => !partial || spans[side].has(file))
    if (tooLarge(selected)) throw new Error('oversize')
    return writeTree(git, path.join(dir, side), selected, spans[side], deadline)
  }
  const base = snapshot('base')
  const head = snapshot('head')
  return { paths, base, head, partial, excluded: raw.base.length + raw.head.length - base.counts.size - head.counts.size }
}
