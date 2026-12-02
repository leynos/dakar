/**
 * Instruction-scope policy: catalogue classification, applicability, and
 * diagnostics.
 *
 * ADR 0004 defines the contract. This module is pure: it imports only the
 * proved kernel, performs no I/O, and never reads the clock or randomness. The
 * Git adapter in `scripts/instruction-discovery.mjs` supplies tree entries,
 * decoded file contents, and the range facts; this module decides what applies
 * to each changed path and which diagnostics describe the rest.
 *
 * @module
 */
import { applicableIndices } from './instruction-scope-kernel.ts'
/** Exact, case-sensitive name of a repository instruction file. */
export const INSTRUCTION_FILE_NAME = 'AGENTS.md'
/** Maximum instruction text retained per file, in UTF-16 code units. */
export const MAX_INSTRUCTION_CHARS = 24_000
/** Maximum instruction blob size the adapter reads, in bytes (4 MiB). */
export const MAX_INSTRUCTION_BLOB_BYTES = 4 * 1024 * 1024
/** Lower-cased name used only to recognise spelling variants of the file name. */
const INSTRUCTION_FILE_STEM = 'agents.md'
/**
 * Stable structural diagnostic codes.
 *
 * Each code maps to the SARIF rule identifier `dakar/instruction/<code>`; the
 * codes are a contract that roadmap item 2.3.2 reports unchanged.
 */
export type InstructionDiagnosticCode =
  | 'name-case-variant'
  | 'entry-symlink'
  | 'entry-not-blob'
  | 'entry-too-large'
  | 'content-truncated'
  | 'content-invalid-utf8'
  | 'range-instruction-changed'
  | 'path-scope-changed'
  | 'path-unresolvable'
/** Severity assigned to each diagnostic code. */
const DIAGNOSTIC_SEVERITY: Readonly<Record<InstructionDiagnosticCode, 'note' | 'warning'>> = Object.freeze({
  'name-case-variant': 'note',
  'entry-symlink': 'warning',
  'entry-not-blob': 'warning',
  'entry-too-large': 'warning',
  'content-truncated': 'note',
  'content-invalid-utf8': 'warning',
  'range-instruction-changed': 'warning',
  'path-scope-changed': 'warning',
  'path-unresolvable': 'warning',
})
/** One structural anomaly that prevented an instruction file from applying verbatim. */
export interface InstructionDiagnostic {
  /** Stable code naming the anomaly. */
  readonly code: InstructionDiagnosticCode
  /** Reporting severity for the code. */
  readonly severity: 'note' | 'warning'
  /** SARIF rule identifier, `dakar/instruction/<code>`. */
  readonly ruleId: string
  /** Repository-relative path of the affected file; absent for aggregated counts. */
  readonly path?: string
  /** Number of affected paths; present only for `path-unresolvable`. */
  readonly count?: number
}
/** Directory scope of an instruction file; a glob scope is reserved for future sources. */
export type InstructionScope = {
  /** Discriminator for the scope kind. */
  readonly kind: 'directory'
  /** Repository-relative directory segments; empty for the repository root. */
  readonly segments: readonly string[]
}
/** Directories to list for a change set, plus the malformed-path count. */
export interface InstructionDirectories {
  /** Ancestor directory keys to list, sorted; the repository root is `''`. */
  readonly directories: readonly string[]
  /** Number of distinct malformed changed paths. */
  readonly unresolvable: number
}
/** Classification of listed tree entries. */
export interface TreeEntryClassification {
  /** Entries that are regular instruction files and should be read. */
  readonly accepted: readonly TreeEntry[]
  /** Diagnostics for entries that were reported instead of read. */
  readonly diagnostics: readonly InstructionDiagnostic[]
}
/** Retained text decoded from one trusted instruction blob. */
export interface DecodedInstructionContent {
  /** Text retained from the blob, at most `MAX_INSTRUCTION_CHARS` code units. */
  readonly content: string
  /** True when the blob exceeded the retention limit. */
  readonly truncated: boolean
  /** True when the bytes were not valid UTF-8 and were decoded with replacement. */
  readonly invalidUtf8: boolean
}
/** One detected rename. */
export interface InstructionRename {
  /** Source path of the rename. */
  readonly from: string
  /** Destination path of the rename. */
  readonly to: string
}
/** Instruction-relevant kind of one listed tree entry, translated by the adapter. */
export type InstructionEntryKind = 'regular-file' | 'symlink' | 'directory' | 'other'
/** One entry from a non-recursive directory listing at the trusted commit. */
export interface TreeEntry {
  /** Repository-relative path of the entry. */
  readonly path: string
  /** Domain kind translated from the Git entry by the adapter. */
  readonly kind: InstructionEntryKind
  /** Git object identifier of the entry. */
  readonly objectId: string
}
/** An accepted instruction file with its trusted text. */
export interface InstructionFile {
  /** Repository-relative path of the file. */
  readonly path: string
  /** Directory scope derived from the path. */
  readonly scope: InstructionScope
  /** Git object identifier the text was read from. */
  readonly objectId: string
  /** Text retained from the trusted blob, at most `MAX_INSTRUCTION_CHARS` code units. */
  readonly content: string
  /** True when the trusted blob was longer than the retention limit. */
  readonly truncated: boolean
}
/** The reviewed change facts the policy needs, as supplied by the adapter. */
export interface ChangeSet {
  /** Rename-free changed paths; both sides of a rename appear here. */
  readonly paths: readonly string[]
  /** Detected renames, used to report instruction-scope changes. */
  readonly renames: readonly InstructionRename[]
  /** Any-case `AGENTS.md` paths changed since the merge base. */
  readonly instructionChanges: readonly string[]
}
/** One group of changed paths that share an identical instruction chain. */
export interface InstructionChain {
  /** Indices into `InstructionScopeReport.files`, root first. */
  readonly fileIndices: readonly number[]
  /** Changed paths governed by this chain, sorted by code unit. */
  readonly paths: readonly string[]
}
/** The complete instruction-scope report for one reviewed change. */
export interface InstructionScopeReport {
  /** Resolved trusted instruction commit the files came from. */
  readonly trustedCommit: string
  /** Accepted instruction files, ordered by directory depth and then path. */
  readonly files: readonly InstructionFile[]
  /** Distinct chains with the changed paths that use each. */
  readonly chains: readonly InstructionChain[]
  /** Diagnostics sorted by code and then path. */
  readonly diagnostics: readonly InstructionDiagnostic[]
}
interface InstructionDiagnosticInput {
  readonly code: InstructionDiagnosticCode
  readonly path?: string
  readonly count?: number
}
/** Build one frozen diagnostic value. */
function makeDiagnostic(input: InstructionDiagnosticInput): InstructionDiagnostic {
  const base = {
    code: input.code,
    severity: DIAGNOSTIC_SEVERITY[input.code],
    ruleId: `dakar/instruction/${input.code}`,
  }
  if (input.count === undefined) return Object.freeze({ ...base, path: input.path })
  return Object.freeze({ ...base, count: input.count })
}
/**
 * Build one frozen diagnostic for an adapter-supplied anomaly.
 *
 * The adapter knows facts the pure policy cannot see, such as a blob's size
 * and whether its bytes decoded cleanly. It uses this factory so severities
 * and rule identifiers stay owned by the policy.
 *
 * @param input - Code, affected path, and optional aggregate count.
 * @returns The frozen diagnostic value.
 */
export function instructionDiagnostic(input: InstructionDiagnosticInput): InstructionDiagnostic {
  return makeDiagnostic(input)
}
const INVALID_PATH_SEGMENTS = new Set(['', '.', '..'])
// Absolute, C-quoted, backslash, or NUL paths cannot name a repository location.
function isUnresolvablePath(path: string): boolean {
  return (
    path === '' ||
    path.startsWith('/') ||
    path.startsWith('"') ||
    path.endsWith('"') ||
    path.includes('\\') ||
    path.includes('\u0000')
  )
}
// A malformed path gets the root chain only and is counted under path-unresolvable.
function repositorySegments(path: string): readonly string[] | undefined {
  if (isUnresolvablePath(path)) return undefined
  const segments = path.split('/')
  return segments.every((segment) => !INVALID_PATH_SEGMENTS.has(segment)) ? segments : undefined
}
/** Parent-directory segments of a path, or undefined when the path is malformed. */
function parentSegments(path: string): readonly string[] | undefined {
  const segments = repositorySegments(path)
  if (segments === undefined) return undefined
  return segments.slice(0, -1)
}
/** Final path segment, used for name checks. */
function finalSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}
/** True when the path names an instruction file in any letter case. */
function isInstructionFileName(path: string): boolean {
  return finalSegment(path).toLowerCase() === INSTRUCTION_FILE_STEM
}
/** Compare two index lists lexicographically by code unit. */
function compareIndexLists(left: readonly number[], right: readonly number[]): number {
  const shared = Math.min(left.length, right.length)
  for (let index = 0; index < shared; index += 1) {
    const difference = left[index]! - right[index]!
    if (difference !== 0) return difference
  }
  return left.length - right.length
}
/** Compare two index lists for exact equality. */
function sameIndexList(left: readonly number[], right: readonly number[]): boolean {
  return compareIndexLists(left, right) === 0
}
/** Compare files by directory depth and then path. */
function compareFiles(left: InstructionFile, right: InstructionFile): number {
  const difference = left.scope.segments.length - right.scope.segments.length
  if (difference !== 0) return difference
  if (left.path < right.path) return -1
  return left.path > right.path ? 1 : 0
}
/** Compare diagnostics by code, then path, then count, by code unit. */
function compareDiagnostics(left: InstructionDiagnostic, right: InstructionDiagnostic): number {
  if (left.code !== right.code) return left.code < right.code ? -1 : 1
  const leftPath = left.path ?? ''
  const rightPath = right.path ?? ''
  if (leftPath !== rightPath) return leftPath < rightPath ? -1 : 1
  return (left.count ?? 0) - (right.count ?? 0)
}
/**
 * Compute the directories the adapter must list for these changes.
 *
 * The root directory (`''`) is always included when any change path exists,
 * because every resolvable path can inherit the root file and every malformed
 * path is given the root chain. Rename sources and destinations are included so
 * their chains can be compared.
 *
 * @param changes - Reviewed change facts.
 * @returns Directory keys to list, sorted, and the number of distinct malformed paths.
 */
export function instructionDirectories(changes: ChangeSet): InstructionDirectories {
  const directories = new Set<string>()
  const malformed = new Set<string>()
  const paths = [...changes.paths, ...changes.renames.flatMap((rename) => [rename.from, rename.to])]
  if (paths.length > 0) directories.add('')
  for (const path of paths) {
    const parent = parentSegments(path)
    if (parent === undefined) {
      malformed.add(path)
      continue
    }
    for (let depth = 0; depth <= parent.length; depth += 1) {
      directories.add(parent.slice(0, depth).join('/'))
    }
  }
  return { directories: Object.freeze([...directories].toSorted()), unresolvable: malformed.size }
}
/**
 * Classify listed tree entries into instruction files to read and diagnostics.
 *
 * Only a regular blob (mode `100644` or `100755`) named exactly `AGENTS.md` is
 * accepted. A symbolic link, a directory, a submodule, and any other name
 * spelling are reported instead of being read.
 *
 * @param entries - Entries from the listed directories, in any order.
 * @returns Accepted entries and the diagnostics that explain the others.
 */
export function classifyTreeEntries(entries: readonly TreeEntry[]): TreeEntryClassification {
  const accepted: TreeEntry[] = []
  const diagnostics: InstructionDiagnostic[] = []
  for (const entry of entries) {
    const name = finalSegment(entry.path)
    if (name === INSTRUCTION_FILE_NAME) {
      if (entry.kind === 'regular-file') accepted.push(entry)
      else if (entry.kind === 'symlink') diagnostics.push(makeDiagnostic({ code: 'entry-symlink', path: entry.path }))
      else diagnostics.push(makeDiagnostic({ code: 'entry-not-blob', path: entry.path }))
    } else if (name.toLowerCase() === INSTRUCTION_FILE_STEM) {
      diagnostics.push(makeDiagnostic({ code: 'name-case-variant', path: entry.path }))
    }
  }
  return { accepted: Object.freeze(accepted), diagnostics: Object.freeze(diagnostics) }
}
/**
 * Decode a trusted instruction blob into retained text.
 *
 * Invalid UTF-8 is decoded with replacement characters and reported, rather
 * than failing the review: a mis-encoded instruction file is a content
 * anomaly, not a Git failure. Text is truncated to `MAX_INSTRUCTION_CHARS`
 * UTF-16 code units.
 *
 * @param bytes - Raw blob bytes read from the trusted commit.
 * @returns Retained text, whether it was truncated, and whether the bytes were invalid UTF-8.
 */
export function decodeInstructionContent(bytes: Uint8Array): DecodedInstructionContent {
  let content: string
  let invalidUtf8 = false
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    invalidUtf8 = true
    content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
  }
  const truncated = content.length > MAX_INSTRUCTION_CHARS
  return {
    content: truncated ? content.slice(0, MAX_INSTRUCTION_CHARS) : content,
    truncated,
    invalidUtf8,
  }
}
/** Collect every distinct changed path mentioned by the change set. */
function allChangedPaths(changes: ChangeSet): readonly string[] {
  const paths = new Set<string>(changes.paths)
  for (const rename of changes.renames) {
    paths.add(rename.from)
    paths.add(rename.to)
  }
  return [...paths]
}
/** Deduplicate diagnostics by code, path, and count, then sort them. */
function finaliseDiagnostics(diagnostics: readonly InstructionDiagnostic[]): readonly InstructionDiagnostic[] {
  const seen = new Set<string>()
  const unique: InstructionDiagnostic[] = []
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.code}\u0000${diagnostic.path ?? ''}\u0000${diagnostic.count ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(diagnostic)
  }
  return Object.freeze(unique.toSorted(compareDiagnostics))
}
/** Copy a file into a frozen value so callers cannot mutate the report. */
function freezeFile(file: InstructionFile): InstructionFile {
  return Object.freeze({
    path: file.path,
    scope: Object.freeze({ kind: 'directory', segments: Object.freeze([...file.scope.segments]) }),
    objectId: file.objectId,
    content: file.content,
    truncated: file.truncated,
  })
}
interface ChainGroup {
  readonly fileIndices: readonly number[]
  readonly paths: string[]
}
interface ChainGrouping {
  readonly chains: readonly InstructionChain[]
  readonly malformed: number
}
/** The root chain used for a path that cannot be parsed. */
function rootOnlyChain(rootIndex: number): readonly number[] {
  return rootIndex === -1 ? [] : [rootIndex]
}
interface ChainAppend {
  readonly fileIndices: readonly number[]
  readonly path: string
}
/** Append one changed path to its chain group, creating the group when needed. */
function addPathToChain(groups: Map<string, ChainGroup>, entry: ChainAppend): void {
  const key = entry.fileIndices.join(',')
  const group = groups.get(key)
  if (group === undefined) groups.set(key, { fileIndices: entry.fileIndices, paths: [entry.path] })
  else group.paths.push(entry.path)
}
/** Freeze one chain group for the report. */
function freezeChain(group: ChainGroup): InstructionChain {
  return Object.freeze({
    fileIndices: Object.freeze([...group.fileIndices]),
    paths: Object.freeze(group.paths.toSorted()),
  })
}
/** Group every changed path by its applicable chain. */
function groupChains(
  directories: readonly (readonly string[])[],
  rootIndex: number,
  changes: ChangeSet,
): ChainGrouping {
  const groups = new Map<string, ChainGroup>()
  const malformed = new Set<string>()
  for (const path of allChangedPaths(changes)) {
    const parent = parentSegments(path)
    if (parent === undefined) malformed.add(path)
    const fileIndices = parent === undefined ? rootOnlyChain(rootIndex) : applicableIndices(directories, parent)
    addPathToChain(groups, { fileIndices, path })
  }
  const chains = [...groups.values()]
    .map((group) => freezeChain(group))
    .toSorted((left, right) => compareIndexLists(left.fileIndices, right.fileIndices))
  return { chains, malformed: malformed.size }
}
/** True when a rename moves a path between two different instruction chains. */
function changesScope(chainFor: (path: string) => readonly number[] | undefined, rename: InstructionRename): boolean {
  const fromChain = chainFor(rename.from)
  const toChain = chainFor(rename.to)
  return fromChain !== undefined && toChain !== undefined && !sameIndexList(fromChain, toChain)
}
interface DiagnosticsInput {
  readonly files: readonly InstructionFile[]
  readonly changes: ChangeSet
  readonly supplied: readonly InstructionDiagnostic[]
  readonly chainFor: (path: string) => readonly number[] | undefined
  readonly malformed: number
}
/** Assemble policy diagnostics from the files, change facts, and supplied diagnostics. */
function collectDiagnostics(input: DiagnosticsInput): readonly InstructionDiagnostic[] {
  const collected = [...input.supplied]
  for (const file of input.files) {
    if (file.truncated) collected.push(makeDiagnostic({ code: 'content-truncated', path: file.path }))
  }
  for (const path of input.changes.instructionChanges) {
    if (isInstructionFileName(path)) collected.push(makeDiagnostic({ code: 'range-instruction-changed', path }))
  }
  for (const rename of input.changes.renames) {
    if (changesScope(input.chainFor, rename)) {
      collected.push(makeDiagnostic({ code: 'path-scope-changed', path: rename.to }))
    }
  }
  if (input.malformed > 0) collected.push(makeDiagnostic({ code: 'path-unresolvable', count: input.malformed }))
  return collected
}
/** One blob read for an instruction entry. */
export interface InstructionBlob {
  /** Git object identifier the bytes came from. */
  readonly objectId: string
  /** Raw bytes, or undefined when the blob was not read. */
  readonly bytes?: Uint8Array
  /** True when the blob exceeded the byte bound. */
  readonly tooLarge?: boolean
}
/** Root instruction workflow arguments. */
export interface RootInstructionArguments {
  /** Source label, `<commit>:AGENTS.md`. */
  readonly source: string
  /** Retained instruction text. */
  readonly content: string
  /** True when the text exceeded the retention limit. */
  readonly truncated: boolean
}
/** Root instruction resolution for the workflow arguments. */
export interface RootInstructionReport {
  /** Workflow arguments, or undefined when no usable root file exists. */
  readonly instructions?: RootInstructionArguments
  /** Diagnostics to report on stderr. */
  readonly diagnostics: readonly InstructionDiagnostic[]
}
/** The accepted root instruction entry, or undefined when none exists. */
export function rootInstructionEntry(entries: readonly TreeEntry[]): TreeEntry | undefined {
  return classifyTreeEntries(entries).accepted.find((entry) => entry.path === INSTRUCTION_FILE_NAME)
}
/** Accepted instruction files and the diagnostics for rejected or degraded entries. */
export interface InstructionCatalogue {
  /** Accepted instruction files, in listing order. */
  readonly files: readonly InstructionFile[]
  /** Diagnostics for rejected or degraded entries. */
  readonly diagnostics: readonly InstructionDiagnostic[]
}
/** Build the instruction catalogue from listed entries and their blobs. */
export function resolveInstructionCatalogue(
  entries: readonly TreeEntry[],
  blobs: readonly InstructionBlob[],
): InstructionCatalogue {
  const classified = classifyTreeEntries(entries)
  const diagnostics = [...classified.diagnostics]
  const files = []
  for (const entry of classified.accepted) {
    const blob = blobs.find((candidate) => candidate.objectId === entry.objectId)
    if (blob?.tooLarge === true) {
      diagnostics.push(makeDiagnostic({ code: 'entry-too-large', path: entry.path }))
      continue
    }
    if (blob?.bytes === undefined) continue
    const decoded = decodeInstructionContent(blob.bytes)
    if (decoded.invalidUtf8) diagnostics.push(makeDiagnostic({ code: 'content-invalid-utf8', path: entry.path }))
    const segments = parentSegments(entry.path) ?? []
    const scope: InstructionScope = { kind: 'directory', segments }
    files.push({
      path: entry.path,
      scope,
      objectId: entry.objectId,
      content: decoded.content,
      truncated: decoded.truncated,
    })
  }
  return { files, diagnostics }
}
/** Resolve the root instruction text and its diagnostics from listed entries and blobs. */
export function resolveRootInstructions(
  commit: string,
  entries: readonly TreeEntry[],
  blobs: readonly InstructionBlob[],
): RootInstructionReport {
  const catalogue = resolveInstructionCatalogue(entries, blobs)
  const root = catalogue.files.find((file) => file.path === INSTRUCTION_FILE_NAME)
  if (root === undefined) return { diagnostics: catalogue.diagnostics }
  const diagnostics = [...catalogue.diagnostics]
  if (root.truncated) diagnostics.push(makeDiagnostic({ code: 'content-truncated', path: root.path }))
  return {
    instructions: { source: `${commit}:${root.path}`, content: root.content, truncated: root.truncated },
    diagnostics,
  }
}
/**
 * Resolve chains for every changed path and finalise the diagnostics.
 *
 * The catalogue must hold at most one instruction file per directory, which a
 * Git tree guarantees. Files are reordered by directory depth and path, and
 * paths that share an identical chain are grouped. A malformed path receives
 * the root chain only and is counted once under `path-unresolvable`; a rename
 * between different chains yields `path-scope-changed` naming the destination.
 *
 * @param trustedCommit - Resolved trusted instruction commit.
 * @param files - Accepted instruction files with trusted text.
 * @param changes - Reviewed change facts.
 * @param diagnostics - Diagnostics already raised by classification and blob reading.
 * @returns The frozen instruction-scope report.
 */
export function resolveInstructionScope(
  trustedCommit: string,
  files: readonly InstructionFile[],
  changes: ChangeSet,
  diagnostics: readonly InstructionDiagnostic[],
): InstructionScopeReport {
  const orderedFiles = files.toSorted(compareFiles).map((file) => freezeFile(file))
  const directories = orderedFiles.map((file) => file.scope.segments)
  const rootIndex = orderedFiles[0]?.scope.segments.length === 0 ? 0 : -1
  const chainFor = (path: string): readonly number[] | undefined => {
    const parent = parentSegments(path)
    return parent === undefined ? undefined : applicableIndices(directories, parent)
  }
  const grouped = groupChains(directories, rootIndex, changes)
  const collected = collectDiagnostics({
    files: orderedFiles,
    changes,
    supplied: diagnostics,
    chainFor,
    malformed: grouped.malformed,
  })
  return Object.freeze({
    trustedCommit,
    files: Object.freeze(orderedFiles),
    chains: Object.freeze(grouped.chains),
    diagnostics: finaliseDiagnostics(collected),
  })
}
