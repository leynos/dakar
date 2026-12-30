/**
 * Extract bounded relations from two read-only trees inside the optional helper.
 * Only locations cross the process boundary. The host validates them again.
 *
 * @module
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { buildProjectIndexFromFiles, buildSymbolGraphDetailed, queryCallHierarchy, symbolId } from '@lzehrung/codegraph-core'

const input = JSON.parse(readFileSync(0, 'utf8'))
const output = { edges: [], unresolved: 0, omitted: 0, native: 0 }
const limit = 12_000

/** Convert the host's half-open hunk intervals to a membership predicate. */
function touches(ranges, line) {
  return ranges?.some(([first, end]) => line >= first && line < end) ?? false
}

/** Retain precisely located references intersecting a changed line. */
function collectCalls(index, graph, ranges, emit) {
  const definitions = new Map()
  for (const module of index.byFile.values()) {
    for (const def of module.locals) definitions.set(symbolId(def), def)
  }
  for (const [id, def] of definitions) {
    const line = def.range.start.line
    if (!touches(ranges.get(def.file), line)) continue
    for (const direction of ['incoming', 'outgoing']) {
      const result = queryCallHierarchy(graph, id, direction, { depth: 1, limit: 16, callsiteLimit: 4 })
      if (result.status !== 'ok') continue
      output.unresolved += result.unresolvedEdges
      output.omitted += result.omittedSymbols + result.omittedCallsites
      for (const entry of result.entries) {
        const target = direction === 'incoming' ? def : definitions.get(entry.symbolId)
        if (!target) continue
        for (const site of entry.callsites) {
          if (direction === 'incoming' || touches(ranges.get(site.file), site.range.start.line)) {
            emit(site.file, target.file, site.range.start.line, target.range.start.line, 'changed-call')
          }
        }
      }
    }
  }
  // A changed call can sit inside an unchanged declaration or a module body.
  for (const edge of graph.edges) {
    const target = definitions.get(edge.to)
    if (!target || !edge.site) continue
    const siteLine = edge.site.range.start.line
    if (!touches(ranges.get(edge.site.file), siteLine)) continue
    const kind = edge.label === 'calls' ? 'changed-call' : 'changed-reference'
    emit(edge.site.file, target.file, siteLine, target.range.start.line, kind)
  }
  return definitions
}

/** Resolve only explicit path tokens or unambiguous names of changed symbols. */
function collectExamples(ranges, definitions, lines, files, root, emit) {
  const names = new Map()
  for (const def of definitions.values()) {
    const name = def.localName
    if (name.length < 5) continue
    names.set(name, names.has(name) ? undefined : def)
  }
  for (const [file, spans] of ranges) {
    if (!/(?:\.(?:mdx?|rst|adoc|toml|ya?ml|json|ini|conf)|\/Makefile)$|(?:^|[/._-])(?:tests?|spec|examples?)[/._-]/iu.test(file)) continue
    for (const [first, end] of spans) {
      for (let line = first; line < end; line += 1) {
        for (const token of lines(file)[line - 1]?.match(/[\w./-]+/gu) ?? []) {
          const def = names.get(token)
          if (def && touches(ranges.get(def.file), def.range.start.line)) {
            emit(file, def.file, line, def.range.start.line, 'literal-link')
          }
          if (!token.includes('.') || token.startsWith('/')) continue
          const targets = new Set([path.resolve(root, token), path.resolve(path.dirname(file), token)])
          const matches = [...targets].filter((candidate) => files.has(candidate))
          if (matches.length === 1) emit(file, matches[0], line, 1, 'literal-link')
        }
      }
    }
  }
}

/** Index exactly the files named by the host for one side of the review. */
async function extract(side) {
  const root = '/' + side
  const files = new Set(input[side].files.map((file) => path.join(root, file)))
  const ranges = new Map(input[side].changes.map(([file, spans]) => [path.join(root, file), spans]))
  const cache = new Map()
  function lines(file) {
    if (!cache.has(file)) cache.set(file, readFileSync(file, 'utf8').split('\n'))
    return cache.get(file)
  }
  function emit(from, to, a, b, relation) {
    if (!files.has(from) || !files.has(to) || from === to || !(ranges.has(from) || ranges.has(to))) return
    if (output.edges.length >= limit) {
      output.omitted += 1
      return
    }
    output.edges.push({ from: path.relative(root, from), to: path.relative(root, to), a, b, relation, side })
  }
  const index = await buildProjectIndexFromFiles(root, [...files], { cache: 'off', threads: 1 })
  for (const module of index.byFile.values()) {
    if (module.nativeOutcome === 'used') output.native += 1
  }
  const graph = await buildSymbolGraphDetailed(index, { scope: 'all', maxEdges: 50_000 })
  output.omitted += graph.omittedCounts?.edges ?? 0
  const definitions = collectCalls(index, graph, ranges, emit)
  for (const edge of index.graph.edges) {
    if (edge.to.type !== 'file' || !files.has(edge.from) || !files.has(edge.to.path)) continue
    if (!ranges.has(edge.from) && !ranges.has(edge.to.path)) continue
    const occurrences = []
    for (const [i, text] of lines(edge.from).entries()) {
      if (text.includes(edge.raw) && touches(ranges.get(edge.from), i + 1)) occurrences.push(i + 1)
    }
    if (occurrences.length === 1 && edge.resolved === 'precise') {
      emit(edge.from, edge.to.path, occurrences[0], 1, 'changed-reference')
    } else if (ranges.has(edge.from) && ranges.has(edge.to.path)) {
      emit(edge.from, edge.to.path, 1, 1, 'import')
    }
  }
  collectExamples(ranges, definitions, lines, files, root, emit)
}

await extract('head')
await extract('base')
process.stdout.write(JSON.stringify(output))
