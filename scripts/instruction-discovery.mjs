/**
 * Discover `AGENTS.md` instruction files from the trusted review base.
 *
 * Git is the only I/O boundary in this module. Discovery never reads the
 * working tree or the reviewed head: it lists the ancestor directories of the
 * changed paths at the resolved trusted commit, reads the accepted blobs by
 * object id, and hands the facts to the pure policy in
 * `src/workflows/dakar-review/instruction-scope.ts`. Git failures fail the run
 * closed with the documented error prefixes; per-entry anomalies become
 * diagnostics.
 *
 * The module is bundled into the installed CLI together with the TypeScript
 * policy it imports; keep it out of `EXTERNAL_MODULES`, because the installed
 * CLI cannot load TypeScript from `node_modules`.
 *
 * @module
 */

import { spawnSync } from 'node:child_process'
import {
  classifyTreeEntries,
  decodeInstructionContent,
  instructionDiagnostic,
  instructionDirectories,
  INSTRUCTION_FILE_NAME,
  MAX_INSTRUCTION_BLOB_BYTES,
  resolveInstructionScope,
} from '../src/workflows/dakar-review/instruction-scope.ts'

/** Default Git command timeout, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30_000

/** Bound on one directory listing, in bytes. */
const LIST_MAX_BUFFER = 16 * 1024 * 1024

/** Bound on `git cat-file --batch-check` output, in bytes. */
const BATCH_CHECK_MAX_BUFFER = 16 * 1024 * 1024

/** Content budget for one `git cat-file --batch` run, in bytes. */
const BATCH_READ_BUDGET = 32 * 1024 * 1024

/** Bound on one `git cat-file --batch` response, including headers. */
const BATCH_MAX_BUFFER = BATCH_READ_BUDGET + 1024 * 1024

/** Conservative per-object allowance for a batch header, object id, and delimiter. */
const BATCH_OBJECT_OVERHEAD = 128

/**
 * Run one Git command and contextualise its failure.
 *
 * @param {string} repoRoot - absolute path to the repository root.
 * @param {string[]} args - Git arguments following `-C <repoRoot>`.
 * @param {{ prefix: string, fallback: string }} failure - operation-specific diagnostic details.
 * @param {object} [io] - buffers, timeout, input, and output encoding.
 * @returns {string | Buffer} unmodified stdout from the successful Git command.
 */
function runGit(repoRoot, args, failure, io = {}) {
  const options = {
    input: io.input,
    maxBuffer: io.maxBuffer ?? LIST_MAX_BUFFER,
    timeout: io.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    stdio: ['pipe', 'pipe', 'pipe'],
  }
  if (io.binary !== true) options.encoding = 'utf8'
  const result = spawnSync('git', ['-C', repoRoot, ...args], options)
  if (result.error) throw new Error(`${failure.prefix}: ${result.error.message}`)
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.toString('utf8').trim() : ''
    throw new Error(`${failure.prefix}: ${stderr || failure.fallback}`)
  }
  return result.stdout
}

/**
 * Translate a Git entry mode and type into an instruction domain kind.
 *
 * The policy never sees Git's representation: a regular file is a blob with
 * mode `100644` or `100755`, a symbolic link is mode `120000`, a directory is
 * a tree, and anything else is another kind that cannot be an instruction
 * file.
 *
 * @param {string} mode - Git file mode.
 * @param {string} type - Git object type.
 * @returns {'regular-file' | 'symlink' | 'directory' | 'other'} the domain kind.
 */
function entryKind(mode, type) {
  if (mode === '120000') return 'symlink'
  if (type === 'blob' && (mode === '100644' || mode === '100755')) return 'regular-file'
  return type === 'tree' ? 'directory' : 'other'
}

/**
 * Parse `git ls-tree -z` output into domain tree entries.
 *
 * @param {string} output - NUL-delimited listing.
 * @returns {{ path: string, kind: string, objectId: string }[]} parsed entries.
 */
function parseTreeEntries(output) {
  const entries = []
  for (const record of output.split('\u0000')) {
    if (record === '') continue
    const tab = record.indexOf('\t')
    if (tab === -1) throw new Error('git ls-tree returned a malformed record')
    const [mode, type, objectId] = record.slice(0, tab).split(' ')
    entries.push({ path: record.slice(tab + 1), kind: entryKind(mode, type), objectId })
  }
  return entries
}

/**
 * Split a repository-relative path into its parent directory segments.
 *
 * Discovery only receives paths that Git produced, but a caller-supplied
 * `changedPaths` entry may be malformed; such a path is treated as root-level
 * for scope purposes and counted by the policy.
 *
 * @param {string} path - repository-relative path.
 * @returns {string[]} parent-directory segments.
 */
function parentSegments(path) {
  return path
    .split('/')
    .slice(0, -1)
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
}

/**
 * Decide which blobs need reading from `cat-file --batch-check` output.
 *
 * @param {string} output - one `<oid> <type> <size>` or `<oid> missing` line per object.
 * @param {number} maxBytes - largest blob size that is read.
 * @returns {{ decisions: Map<string, object>, readable: { objectId: string, size: number }[] }}
 *   settled ids and the readable blobs with their byte sizes.
 */
function classifyBlobSizes(output, maxBytes) {
  const decisions = new Map()
  const readable = []
  for (const line of output.split('\n')) {
    if (line === '') continue
    const [objectId, type, size] = line.split(' ')
    if (type !== 'blob') {
      decisions.set(objectId, { objectId, missing: true })
      continue
    }
    const byteLength = Number(size)
    if (byteLength > maxBytes) {
      decisions.set(objectId, { objectId, tooLarge: true })
      continue
    }
    readable.push({ objectId, size: byteLength })
  }
  return { decisions, readable }
}

/**
 * Parse one `cat-file --batch` response for each requested object id.
 *
 * @param {Buffer} output - raw batch output.
 * @param {string[]} objectIds - requested ids, in request order.
 * @param {{ prefix: string, fallback: string }} failure - diagnostic details.
 * @returns {Map<string, object>} per-id bytes or missing markers.
 */
function parseBatchOutput(output, objectIds, failure) {
  const results = new Map()
  let offset = 0
  for (const objectId of objectIds) {
    const headerEnd = output.indexOf(0x0A, offset)
    if (headerEnd === -1) throw new Error(`${failure.prefix}: git cat-file returned a truncated response`)
    const [headerId, headerType, headerSize] = output.toString('utf8', offset, headerEnd).split(' ')
    offset = headerEnd + 1
    if (headerType === 'missing') {
      results.set(objectId, { objectId: headerId, missing: true })
      continue
    }
    const size = Number(headerSize)
    results.set(objectId, { objectId, bytes: output.subarray(offset, offset + size) })
    offset += size + 1
  }
  return results
}

/**
 * Split readable blobs into batches whose cat-file response fits one buffer.
 *
 * There is no global file-count or total-size cap: every applicable file is
 * read, in as many bounded batches as its catalogue needs. A single blob is
 * already limited to `MAX_INSTRUCTION_BLOB_BYTES`, well below the budget.
 *
 * @param {{ objectId: string, size: number }[]} readable - readable blobs in request order.
 * @param {number} budget - largest response size, including per-object headers, in one batch.
 * @returns {string[][]} object ids grouped into bounded batches.
 */
function blobBatches(readable, budget) {
  const batches = []
  let current = []
  let total = 0
  for (const blob of readable) {
    const cost = blob.size + BATCH_OBJECT_OVERHEAD
    if (current.length > 0 && total + cost > budget) {
      batches.push(current)
      current = []
      total = 0
    }
    current.push(blob.objectId)
    total += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * Create the Git reader used by instruction discovery.
 *
 * Every method runs one bounded, non-interactive Git process. The reader is a
 * plain object of functions so tests can substitute an in-memory equivalent.
 *
 * @param {string} repoRoot - absolute path to the repository root.
 * @param {{ timeoutMs?: number, batchReadBudget?: number, onBatch?: (objectCount: number) => void }} [options]
 *   per-command timeout, response budget for one blob batch, and an
 *   observation hook called with each batch's object count.
 * @returns {object} reader functions `topLevel`, `resolveCommit`,
 *   `listDirectories`, `readBlobs`, `mergeBase`, `changedPaths`, and
 *   `renames`.
 */
export function createGitReader(repoRoot, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  // A single accepted blob must still fit one batch, so the budget never drops
  // below the per-file bound plus its header allowance.
  const batchReadBudget = Math.max(
    options.batchReadBudget ?? BATCH_READ_BUDGET,
    MAX_INSTRUCTION_BLOB_BYTES + BATCH_OBJECT_OVERHEAD,
  )
  const onBatch = options.onBatch ?? (() => {})

  return {
    /** Resolve the repository top level. */
    topLevel() {
      const failure = { prefix: 'cannot resolve repository top level', fallback: 'git rev-parse failed' }
      return runGit(repoRoot, ['rev-parse', '--show-toplevel'], failure, { timeoutMs }).trim()
    },

    /**
     * Resolve a Git revision to a commit id.
     *
     * @param {string} ref - revision name.
     * @param {string} [prefix] - failure prefix; defaults to the trusted-base wording.
     * @returns {string} the resolved commit id.
     */
    resolveCommit(ref, prefix = `cannot resolve trusted review base ${ref}`) {
      const failure = { prefix, fallback: 'git rev-parse failed' }
      const args = ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]
      return runGit(repoRoot, args, failure, { timeoutMs }).trim()
    },

    /**
     * List the entries of each directory at a commit, non-recursively.
     *
     * `--full-tree` makes every pathspec relative to the repository root, so a
     * `--repo-root` inside a subdirectory still lists the true root entries.
     *
     * @param {string} commit - commit id to list.
     * @param {string[]} directories - repository-relative directory keys; the root is `''`.
     * @returns {{ path: string, mode: string, type: string, objectId: string }[]} listed entries.
     */
    listDirectories(commit, directories) {
      if (directories.length === 0) return []
      const failure = { prefix: `cannot inspect ${commit}:AGENTS.md`, fallback: 'git ls-tree failed' }
      const pathspecs = directories.map((directory) => (directory === '' ? './' : `${directory}/`))
      const args = ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit, '--', ...pathspecs]
      return parseTreeEntries(runGit(repoRoot, args, failure, { timeoutMs, maxBuffer: LIST_MAX_BUFFER }))
    },

    /**
     * Read blobs by object id, refusing anything over the byte bound.
     *
     * A `--batch-check` pass keeps oversized blobs from being transferred at
     * all; the surviving ids are read through size-bounded `--batch` runs.
     *
     * @param {string} commit - trusted commit id used in error prefixes.
     * @param {string[]} objectIds - blob object ids to read.
     * @param {number} maxBytes - largest blob size that is read.
     * @returns {{ objectId: string, bytes?: Buffer, tooLarge?: boolean, missing?: boolean }[]} per-id results.
     */
    readBlobs(commit, objectIds, maxBytes) {
      if (objectIds.length === 0) return []
      const failure = { prefix: `cannot read ${commit}:AGENTS.md`, fallback: 'git cat-file failed' }
      const uniqueIds = [...new Set(objectIds)]
      const input = `${uniqueIds.join('\n')}\n`
      const checkOutput = runGit(repoRoot, ['cat-file', '--batch-check'], failure, {
        input,
        timeoutMs,
        maxBuffer: BATCH_CHECK_MAX_BUFFER,
      })
      const { decisions, readable } = classifyBlobSizes(checkOutput, maxBytes)
      const results = new Map(decisions)
      for (const batch of blobBatches(readable, batchReadBudget)) {
        onBatch(batch.length)
        const batchInput = `${batch.join('\n')}\n`
        const output = runGit(repoRoot, ['cat-file', '--batch'], failure, {
          input: batchInput,
          timeoutMs,
          maxBuffer: batchReadBudget + 1024 * 1024,
          binary: true,
        })
        for (const [objectId, value] of parseBatchOutput(output, batch, failure)) results.set(objectId, value)
      }
      return objectIds.map((objectId) => results.get(objectId) ?? { objectId, missing: true })
    },

    /**
     * Find the merge base of two commits.
     *
     * @param {string} left - first commit.
     * @param {string} right - second commit.
     * @returns {string} the merge-base commit id.
     */
    mergeBase(left, right) {
      const failure = { prefix: `cannot inspect ${left}:AGENTS.md`, fallback: 'git merge-base failed' }
      return runGit(repoRoot, ['merge-base', left, right], failure, { timeoutMs }).trim()
    },

    /**
     * List changed paths between two commits, without rename detection.
     *
     * @param {string} base - older commit.
     * @param {string} head - newer commit.
     * @returns {string[]} changed paths, including both sides of a rename.
     */
    changedPaths(base, head) {
      const failure = { prefix: `cannot inspect ${base}:AGENTS.md`, fallback: 'git diff failed' }
      const args = ['diff', '--no-renames', '--name-only', '-z', base, head]
      const output = runGit(repoRoot, args, failure, { timeoutMs, maxBuffer: LIST_MAX_BUFFER })
      return output.split('\u0000').filter((path) => path !== '')
    },

    /**
     * Detect renames between two commits.
     *
     * @param {string} base - older commit.
     * @param {string} head - newer commit.
     * @returns {{ from: string, to: string }[]} detected renames.
     */
    renames(base, head) {
      const failure = { prefix: `cannot inspect ${base}:AGENTS.md`, fallback: 'git diff failed' }
      const args = ['diff', '--name-status', '-z', '-M', base, head]
      const output = runGit(repoRoot, args, failure, { timeoutMs, maxBuffer: LIST_MAX_BUFFER })
      const records = output.split('\u0000')
      const renames = []
      let index = 0
      while (index < records.length) {
        const status = records[index]
        if (status === '') break
        if (status.startsWith('R') || status.startsWith('C')) {
          renames.push({ from: records[index + 1], to: records[index + 2] })
          index += 3
        } else {
          index += 2
        }
      }
      return renames
    },
  }
}

/** True when a path names an instruction file in any letter case. */
function isInstructionFileName(path) {
  return path.slice(path.lastIndexOf('/') + 1).toLowerCase() === INSTRUCTION_FILE_NAME.toLowerCase()
}

/**
 * @typedef {object} InstructionArguments Trusted root instruction workflow arguments.
 *
 * @property {string} source - Source label, `<sha>:AGENTS.md`.
 * @property {string} content - Retained instruction text.
 * @property {boolean} truncated - True when the text exceeded the retention limit.
 */

/**
 * @typedef {object} RootInstructionLoad Root instruction loading result.
 *
 * @property {string} commit - Resolved trusted commit id.
 * @property {InstructionArguments | undefined} instructions - Workflow arguments, or undefined when no usable file exists.
 * @property {readonly object[]} diagnostics - Diagnostics to report on stderr.
 */

/**
 * Read the repository-root `AGENTS.md` from the trusted commit.
 *
 * @param {object} reader - Git reader from `createGitReader` or an in-memory substitute.
 * @param {string} baseRef - trusted Git revision preceding the reviewed range.
 * @returns {RootInstructionLoad} the resolved commit, the workflow argument
 *   shape (or undefined when no usable root file exists), and the diagnostics
 *   to warn about.
 */
export function loadRootInstructions(reader, baseRef) {
  const commit = reader.resolveCommit(baseRef)
  const entries = reader.listDirectories(commit, [''])
  const classified = classifyTreeEntries(entries)
  const rootEntry = classified.accepted.find((entry) => entry.path === INSTRUCTION_FILE_NAME)
  if (rootEntry === undefined) return { commit, instructions: undefined, diagnostics: classified.diagnostics }
  const [blob] = reader.readBlobs(commit, [rootEntry.objectId], MAX_INSTRUCTION_BLOB_BYTES)
  if (blob.tooLarge === true) {
    const diagnostic = instructionDiagnostic({ code: 'entry-too-large', path: rootEntry.path })
    return { commit, instructions: undefined, diagnostics: [...classified.diagnostics, diagnostic] }
  }
  if (blob.bytes === undefined) {
    throw new Error(`cannot read ${commit}:AGENTS.md: git cat-file returned no content`)
  }
  const decoded = decodeInstructionContent(blob.bytes)
  const diagnostics = [...classified.diagnostics]
  if (decoded.invalidUtf8) diagnostics.push(instructionDiagnostic({ code: 'content-invalid-utf8', path: rootEntry.path }))
  if (decoded.truncated) diagnostics.push(instructionDiagnostic({ code: 'content-truncated', path: rootEntry.path }))
  return {
    commit,
    instructions: { source: `${commit}:AGENTS.md`, content: decoded.content, truncated: decoded.truncated },
    diagnostics,
  }
}

/**
 * Discover the full instruction scope for a reviewed change.
 *
 * The range facts come from the merge base of the trusted commit and the head,
 * so earlier reviewed increments and both sides of a rename are included. The
 * supplied `changedPaths` are merged in so every reviewed path receives a
 * chain even when the caller's range is narrower.
 *
 * @param {object} reader - Git reader from `createGitReader` or an in-memory substitute.
 * @param {{ baseRef: string, headRef: string, changedPaths: readonly string[] }} range - review range and reviewed paths.
 * @returns {object} the frozen instruction-scope report from the policy.
 */
export function discoverInstructionScope(reader, range) {
  const trustedCommit = reader.resolveCommit(range.baseRef)
  const headCommit = reader.resolveCommit(range.headRef, `cannot resolve review head ${range.headRef}`)
  const mergeBase = reader.mergeBase(trustedCommit, headCommit)
  const rangeChanges = reader.changedPaths(mergeBase, headCommit)
  const renames = reader.renames(mergeBase, headCommit)
  const instructionChanges = rangeChanges.filter((path) => isInstructionFileName(path))
  const paths = [...new Set([...range.changedPaths, ...rangeChanges])].toSorted()
  const changes = { paths, renames, instructionChanges }
  const { directories } = instructionDirectories(changes)
  const entries = reader.listDirectories(trustedCommit, directories)
  const classified = classifyTreeEntries(entries)
  const objectIds = classified.accepted.map((entry) => entry.objectId)
  const blobs = reader.readBlobs(trustedCommit, objectIds, MAX_INSTRUCTION_BLOB_BYTES)
  const diagnostics = [...classified.diagnostics]
  const files = []
  for (const [index, entry] of classified.accepted.entries()) {
    const blob = blobs[index]
    if (blob.tooLarge === true) {
      diagnostics.push(instructionDiagnostic({ code: 'entry-too-large', path: entry.path }))
      continue
    }
    if (blob.bytes === undefined) {
      throw new Error(`cannot read ${trustedCommit}:AGENTS.md: git cat-file returned no content`)
    }
    const decoded = decodeInstructionContent(blob.bytes)
    if (decoded.invalidUtf8) diagnostics.push(instructionDiagnostic({ code: 'content-invalid-utf8', path: entry.path }))
    files.push({
      path: entry.path,
      scope: { kind: 'directory', segments: parentSegments(entry.path) },
      objectId: entry.objectId,
      content: decoded.content,
      truncated: decoded.truncated,
    })
  }
  return resolveInstructionScope(trustedCommit, files, changes, diagnostics)
}
