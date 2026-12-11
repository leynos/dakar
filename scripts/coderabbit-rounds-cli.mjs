/**
 * Harvest CodeRabbit review rounds into Dakar's evaluation corpus.
 *
 * Commands:
 *
 * - `candidates --search <query> [--out <file>]` lists merged pull requests
 *   matching a GitHub search whose first CodeRabbit review recorded a commit.
 * - `record --round <owner/repo#pr> …` reconstructs each round, verifies its
 *   commits in a blobless clone, writes its record, and pins it in the live
 *   corpus.
 * - `tag --round <owner/repo#pr> … [--dry-run]` creates the `dakar-eval` tags
 *   for recorded rounds, after checking that no workflow, on the current
 *   default branch or at either tagged commit, runs on such a tag.
 * - `table` rewrites the round table in the records directory's `README.md`.
 *
 * `--work` names the directory holding clones; `--records-dir` and `--corpus`
 * override `evals/coderabbit-rounds/` and `scripts/live-corpus.json`.
 *
 * This module is the command layer: it sequences the adapters, owns the file
 * writes, and prints results. GitHub access lives in
 * `scripts/coderabbit-github.mjs`, clone and Git access in
 * `scripts/coderabbit-clone.mjs`, and every rule about which rounds qualify
 * and what a record holds in `scripts/coderabbit-rounds.mjs`. A failed `gh`
 * or `git` command always throws, naming the command, so no safeguard can
 * pass on missing evidence.
 *
 * @module
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import {
  commitsAfter,
  describeDiff,
  ensureClone,
  fetchCommits,
  refreshDefaultBranch,
  triggeringWorkflows,
} from './coderabbit-clone.mjs'
import {
  createTag,
  existingTags,
  fetchRound,
  findCandidates,
  parseRoundReference,
} from './coderabbit-github.mjs'
import { buildRoundRecord, corpusEntryFor, pinCorpusEntry, recordedBaseOf, roundRevision } from './coderabbit-rounds.mjs'
import { withRoundsTable } from './rounds-table.mjs'
import { planTags, roundTags } from './tag-policy.mjs'

const ROOT = nodePath.dirname(nodePath.dirname(fileURLToPath(import.meta.url)))

/**
 * @typedef {object} CorpusPaths Where the harvester reads and writes.
 * @property {string} recordsDir The directory holding round records and the README.
 * @property {string} corpus The live corpus file.
 */

/**
 * The committed corpus locations, used unless options override them.
 *
 * @type {Readonly<CorpusPaths>}
 */
export const DEFAULT_PATHS = Object.freeze({
  recordsDir: nodePath.join(ROOT, 'evals', 'coderabbit-rounds'),
  corpus: nodePath.join(ROOT, 'scripts', 'live-corpus.json'),
})

/**
 * Serialize JSON the way the committed corpus files are formatted.
 *
 * @param {unknown} value - the value to write.
 * @returns {string} two-space indented JSON with a final newline.
 */
function jsonText(value) {
  return `${JSON.stringify(value, undefined, 2)}\n`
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
function recordPath(paths, round) {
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
function assertRecordBelongsTo(paths, round) {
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
 * Gather and verify everything a round's record needs.
 *
 * The network steps are explicit: GitHub is read first, then the commits the
 * round depends on are fetched in one named step, and everything after that
 * reads the clone alone.
 *
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @returns {object} the record.
 * @throws {Error} when GitHub or Git fails, a commit cannot be fetched, or the
 *   round has no pre-merge table.
 */
function buildRecord(round, workDir) {
  const fetched = fetchRound(round)
  const head = fetched.review.commit
  const cloneDir = ensureClone(round.repo, workDir)
  const recordedBase = recordedBaseOf(fetched.revisions, head)
  const excluded = recordedBase ? [recordedBase] : []
  fetchCommits(cloneDir, [head, ...excluded, ...fetched.pushedCommits])
  const later = commitsAfter(cloneDir, head, fetched.pushedCommits, excluded)
  const position = roundRevision(fetched.revisions, head, later)
  if (!position.revision) {
    throw new Error(`${round.repo}#${round.pr}: no pre-merge table found for the round on ${head}`)
  }
  return buildRoundRecord({ ...fetched, position, diff: describeDiff(cloneDir, position.recordedBase, head) })
}

/**
 * Write a round's record and pin it in the live corpus.
 *
 * The corpus is checked before anything is written, so a refused pin leaves
 * both files unchanged.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {object} record - the round's record.
 * @throws {Error} when the corpus cannot be read or parsed, the round is
 *   already pinned under another tier, or a file cannot be written.
 */
function writeRecord(paths, round, record) {
  const corpus = pinCorpusEntry(JSON.parse(readFileSync(paths.corpus, 'utf8')), corpusEntryFor(record))
  mkdirSync(paths.recordsDir, { recursive: true })
  writeFileSync(recordPath(paths, round), jsonText(record))
  writeFileSync(paths.corpus, jsonText(corpus))
}

/**
 * Read a round's record, refusing one that belongs to another repository.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @returns {object} the record.
 * @throws {Error} when the record is missing or names another repository.
 */
function readRecord(paths, round) {
  assertRecordBelongsTo(paths, round)
  return JSON.parse(readFileSync(recordPath(paths, round), 'utf8'))
}

/**
 * Find the workflows that creating the round's tags would trigger.
 *
 * GitHub runs the workflows that exist at the tagged commit, and a tag can
 * also match a workflow already on the default branch, so both are read: the
 * remote's current default branch, refreshed first because a cached clone's
 * snapshot can predate a new trigger, and the tree at each tag's target.
 * Every planned tag is checked, so refusing one tag refuses both.
 *
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @param {[string, string][]} wanted - the full tag ref names and the commits they name.
 * @returns {string[]} one line per triggering workflow, reason, and place.
 * @throws {Error} naming the repository when the default branch cannot be
 *   refreshed or a workflow cannot be read; the check fails closed.
 */
function workflowBlockers(round, workDir, wanted) {
  try {
    const cloneDir = ensureClone(round.repo, workDir)
    const defaultBranch = refreshDefaultBranch(cloneDir)
    fetchCommits(cloneDir, wanted.map(([, oid]) => oid))
    const places = [
      ['default branch', defaultBranch],
      ...wanted.map(([, oid]) => [`commit ${oid.slice(0, 8)}`, oid]),
    ]
    const lines = wanted.flatMap(([name]) =>
      places.flatMap(([place, revision]) =>
        triggeringWorkflows(cloneDir, name.slice('refs/tags/'.length), revision).map((line) => `${line} (${place})`),
      ),
    )
    return [...new Set(lines)]
  } catch (error) {
    throw new Error(`${round.repo}: could not check the workflows a tag would trigger: ${error.message}`, {
      cause: error,
    })
  }
}

/**
 * Create a round's missing tags, refusing on conflicts or triggered workflows.
 *
 * Both planned tags are checked before either is created.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @param {string} reference - `owner/repo#number`.
 * @param {string} workDir - the directory holding clones.
 * @param {boolean} dryRun - when true, report without creating tags.
 * @returns {string[]} one line per tag describing what happened.
 * @throws {Error} when the record is missing or foreign, a workflow would
 *   run, a tag points elsewhere, or GitHub or Git fails.
 */
function tagRound(paths, reference, workDir, dryRun) {
  const round = parseRoundReference(reference)
  const record = readRecord(paths, round)
  const names = roundTags(round.pr)
  const wanted = [
    [names.base, record.round.base],
    [names.head, record.round.head],
  ]
  const blockers = workflowBlockers(round, workDir, wanted)
  if (blockers.length > 0) {
    throw new Error(`${reference}: a dakar-eval tag would trigger workflows:\n${blockers.join('\n')}`)
  }
  const { id, tags } = existingTags(round)
  return planTags(wanted, tags).map(({ name, oid, action }) => {
    if (action === 'exists') {
      return `${round.repo} ${name} ${oid}: exists`
    }
    if (!dryRun) {
      createTag(id, name, oid)
    }
    return `${round.repo} ${name} ${oid}: ${dryRun ? 'would create' : 'created'}`
  })
}

/**
 * Load every round record.
 *
 * @param {CorpusPaths} paths - the corpus locations.
 * @returns {object[]} the records.
 * @throws {Error} when the records directory or a record cannot be read, or a
 *   record is not valid JSON.
 */
function loadRecords(paths) {
  return readdirSync(paths.recordsDir)
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(nodePath.join(paths.recordsDir, file), 'utf8')))
}

const OPTIONS = {
  search: { type: 'string' },
  out: { type: 'string' },
  round: { type: 'string', multiple: true },
  work: { type: 'string' },
  'records-dir': { type: 'string' },
  corpus: { type: 'string' },
  'dry-run': { type: 'boolean' },
}

/**
 * @typedef {object} CommandContext What every command receives.
 * @property {Record<string, unknown>} values The parsed options.
 * @property {string} workDir The directory holding clones.
 * @property {CorpusPaths} paths The corpus locations.
 */

/** Each command, keyed by name. */
const COMMANDS = new Map([
  [
    'candidates',
    ({ values }) => {
      const text = jsonText(findCandidates(values.search ?? ''))
      if (values.out) {
        writeFileSync(values.out, text)
      } else {
        process.stdout.write(text)
      }
    },
  ],
  [
    'record',
    ({ values, workDir, paths }) => {
      for (const reference of values.round ?? []) {
        const round = parseRoundReference(reference)
        assertRecordBelongsTo(paths, round)
        const record = buildRecord(round, workDir)
        writeRecord(paths, round, record)
        process.stderr.write(`recorded ${reference}: ${record.round.sizeTier}, ${record.round.toolchain}\n`)
      }
    },
  ],
  [
    'tag',
    ({ values, workDir, paths }) => {
      for (const reference of values.round ?? []) {
        process.stdout.write(`${tagRound(paths, reference, workDir, values['dry-run'] === true).join('\n')}\n`)
      }
    },
  ],
  [
    'table',
    ({ paths }) => {
      const readmePath = nodePath.join(paths.recordsDir, 'README.md')
      const readme = readFileSync(readmePath, 'utf8')
      writeFileSync(readmePath, withRoundsTable(readme, loadRecords(paths)))
    },
  ],
])

/**
 * Run one command.
 *
 * @param {string[]} argv - command-line arguments after the script path.
 * @throws {TypeError} when the command is unknown.
 */
function main(argv) {
  const { positionals, values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  const [command] = positionals
  const runCommand = COMMANDS.get(command)
  if (!runCommand) {
    throw new TypeError(`unknown command ${command ?? '(none)'}; expected ${[...COMMANDS.keys()].join(', ')}`)
  }
  const defaultWorkDir = nodePath.join(tmpdir(), 'dakar-coderabbit-rounds')
  const paths = {
    recordsDir: nodePath.resolve(values['records-dir'] ?? DEFAULT_PATHS.recordsDir),
    corpus: nodePath.resolve(values.corpus ?? DEFAULT_PATHS.corpus),
  }
  runCommand({ values, workDir: nodePath.resolve(values.work ?? defaultWorkDir), paths })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === nodePath.resolve(process.argv[1])) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
