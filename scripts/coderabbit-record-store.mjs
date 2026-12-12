/**
 * Read and write the harvester's files: round records and the live corpus.
 *
 * This is the file layer under `scripts/coderabbit-rounds-cli.mjs`. Each file
 * is written atomically (a temporary file in the same directory, then a
 * rename), so a crash never leaves a half-written JSON file. The record and
 * the corpus are two files, though, and cannot change together; see
 * `writeRecord` for the one partial-failure state that remains.
 *
 * @module
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import nodePath from 'node:path'

import { corpusEntryFor, pinCorpusEntry } from './coderabbit-corpus.mjs'

/**
 * @typedef {object} CorpusPaths Where the harvester reads and writes.
 * @property {string} recordsDir The directory holding round records and the README.
 * @property {string} corpus The live corpus file.
 */

/**
 * Serialize JSON the way the committed corpus files are formatted.
 *
 * @param {unknown} value - the value to write.
 * @returns {string} two-space indented JSON with a final newline.
 */
export function jsonText(value) {
  return `${JSON.stringify(value, undefined, 2)}\n`
}

/**
 * Write a file so that readers see the old content or the new, never a mix.
 *
 * @param {string} path - the file to replace.
 * @param {string} text - its new content.
 * @throws {Error} when the temporary file cannot be written or renamed; the
 *   temporary file is removed and `path` is unchanged.
 */
export function writeFileAtomic(path, text) {
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text)
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Name the record file for a round.
 *
 * The name carries the repository name and pull request number only, so
 * `assertRecordBelongsTo` guards against two owners sharing a name.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @returns {string} the record's path.
 */
export function recordPath(paths, round) {
  return nodePath.join(paths.recordsDir, `${round.name}-pr-${round.pr}.json`)
}

/**
 * Refuse a record file that belongs to a different repository.
 *
 * `owner-a/widget#7` and `owner-b/widget#7` share one file name, so writing
 * the second would destroy the first and `tag` would read the wrong round's
 * commits. A record for the same repository and pull request may be replaced.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @throws {Error} when the file exists and names another repository.
 */
export function assertRecordBelongsTo(paths, round) {
  const path = recordPath(paths, round)
  if (!existsSync(path)) {
    return
  }
  const owner = JSON.parse(readFileSync(path, 'utf8')).repo
  if (owner.toLowerCase() !== round.repo.toLowerCase()) {
    throw new Error(`${path} records ${owner}, not ${round.repo}; refusing to share one record file`)
  }
}

/**
 * Write a round's record and pin it in the live corpus.
 *
 * The corpus is checked before anything is written, so a refused pin leaves
 * both files unchanged. Each file is replaced atomically, record first, then
 * corpus. The two cannot change as one, so a failure between the renames (the
 * corpus file cannot be written, or the process dies) leaves the new record
 * unpinned: the record exists and the corpus lacks its entry, or holds the
 * previous entry for a rerecorded round. Rerunning `record` for the round
 * repairs it, and `tests/coderabbit-corpus.test.mjs` fails while the two
 * disagree.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {object} record - the round's record.
 * @throws {Error} when the corpus cannot be read or parsed, the round is
 *   already pinned under another tier, or a file cannot be written.
 */
export function writeRecord(paths, round, record) {
  const corpus = pinCorpusEntry(JSON.parse(readFileSync(paths.corpus, 'utf8')), corpusEntryFor(record))
  mkdirSync(paths.recordsDir, { recursive: true })
  writeFileAtomic(recordPath(paths, round), jsonText(record))
  writeFileAtomic(paths.corpus, jsonText(corpus))
}

/**
 * Read a round's record, refusing one that belongs to another repository.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @returns {object} the record.
 * @throws {Error} when the record is missing or names another repository.
 */
export function readRecord(paths, round) {
  assertRecordBelongsTo(paths, round)
  return JSON.parse(readFileSync(recordPath(paths, round), 'utf8'))
}

/**
 * Load every round record.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @returns {object[]} the records.
 * @throws {Error} when the records directory or a record cannot be read, or a
 *   record is not valid JSON.
 */
export function loadRecords(paths) {
  return readdirSync(paths.recordsDir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(nodePath.join(paths.recordsDir, file), 'utf8')))
}
