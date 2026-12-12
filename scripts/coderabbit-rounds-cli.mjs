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
 *   default branch or at either tagged commit, runs on such a tag. `--dry-run`
 *   skips only the tag creation: it still contacts GitHub and the remote
 *   repository, and updates the clone cache.
 * - `table` rewrites the round table in the records directory's `README.md`.
 *
 * `--work` names the directory holding clones; `--records-dir` and `--corpus`
 * override `evals/coderabbit-rounds/` and `scripts/live-corpus.json`.
 *
 * This module is the command layer: it sequences the adapters and prints
 * results. GitHub access lives in `scripts/coderabbit-github.mjs`, clone and
 * Git access in `scripts/coderabbit-clone.mjs`, file writes in
 * `scripts/coderabbit-record-store.mjs`, and every rule about which rounds
 * qualify and what a record holds in `scripts/coderabbit-comments.mjs`,
 * `scripts/coderabbit-round-record.mjs`, `scripts/coderabbit-candidates.mjs`,
 * `scripts/coderabbit-record-builder.mjs` and `scripts/coderabbit-corpus.mjs`.
 * A failed `gh` or `git` command always throws, naming the command, so no safeguard can
 * pass on missing evidence.
 *
 * @module
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import {
  commitsAfter,
  describeDiff,
  ensureClone,
  fetchCommits,
  fetchDiffBlobs,
  fetchWorkflowBlobs,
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
import { buildRoundRecord } from './coderabbit-record-builder.mjs'
import { recordedBaseOf, roundRevision } from './coderabbit-round-record.mjs'
import { assertRecordBelongsTo, jsonText, loadRecords, readRecord, writeRecord } from './coderabbit-record-store.mjs'
import { withRoundsTable } from './rounds-table.mjs'
import { planTags, roundTags } from './tag-policy.mjs'

const ROOT = nodePath.dirname(nodePath.dirname(fileURLToPath(import.meta.url)))

/**
 * The committed corpus locations, used unless options override them.
 *
 * @type {Readonly<import('./coderabbit-record-store.mjs').CorpusPaths>}
 */
export const DEFAULT_PATHS = Object.freeze({
  recordsDir: nodePath.join(ROOT, 'evals', 'coderabbit-rounds'),
  corpus: nodePath.join(ROOT, 'scripts', 'live-corpus.json'),
})

/**
 * Gather and verify everything a round's record needs.
 *
 * The network steps are explicit: GitHub is read first, then the commits the
 * round depends on and the blobs of its changed files are fetched in named
 * steps, and everything after that reads the clone alone.
 *
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @returns {object} the record.
 * @throws {Error} when GitHub or Git fails, a commit cannot be fetched, or the
 *   round has no pre-merge table.
 */
function fetchVerifiedRound(round, workDir) {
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
  fetchDiffBlobs(cloneDir, position.recordedBase, head)
  return buildRoundRecord({ ...fetched, position, diff: describeDiff(cloneDir, position.recordedBase, head) })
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
 * This writes to the clone cache and contacts the remote even for a dry run:
 * it fetches the default branch into `refs/dakar-eval/default-branch`, any of
 * the tagged commits the clone lacks, and the workflow files at each place it
 * reads.
 *
 * @param {import('./coderabbit-github.mjs').RoundReference} round - the round.
 * @param {string} workDir - the directory holding clones.
 * @param {[string, string][]} wanted - the full tag ref names and the commits they name.
 * @returns {string[]} one line per triggering workflow, reason, and place.
 * @throws {Error} naming the repository when the default branch cannot be
 *   refreshed or a workflow cannot be read; the check fails closed.
 */
function fetchTriggeringWorkflowLines(round, workDir, wanted) {
  try {
    const cloneDir = ensureClone(round.repo, workDir)
    const defaultBranch = refreshDefaultBranch(cloneDir)
    fetchCommits(cloneDir, wanted.map(([, oid]) => oid))
    const places = [
      ['default branch', defaultBranch],
      ...wanted.map(([, oid]) => [`commit ${oid.slice(0, 8)}`, oid]),
    ]
    fetchWorkflowBlobs(cloneDir, places.map(([, revision]) => revision))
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
 * `--dry-run` withholds only the writes to GitHub. It still contacts GitHub
 * (one read-only query for the round's existing tags) and the repository's
 * remote, and it updates the clone cache under the work directory (see
 * `fetchTriggeringWorkflowLines`). It never changes a record, the corpus, or a tag.
 *
 * @param {import('./coderabbit-record-store.mjs').CorpusPaths} paths - the corpus locations.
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
  const blockers = fetchTriggeringWorkflowLines(round, workDir, wanted)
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

const OPTIONS = {
  search: { type: 'string' },
  out: { type: 'string' },
  round: { type: 'string', multiple: true },
  work: { type: 'string' },
  'records-dir': { type: 'string' },
  corpus: { type: 'string' },
  'dry-run': { type: 'boolean' },
  help: { type: 'boolean' },
}

/** The text `--help` prints; `tag --dry-run` is stated in full because it is not read-only. */
const USAGE = `usage: coderabbit-rounds-cli.mjs <command> [options]

commands:
  candidates --search <query> [--out <file>]   list candidate rounds
  record --round <owner/repo#pr> ...           write each record and pin it
  tag --round <owner/repo#pr> ... [--dry-run]  create the dakar-eval tags
  table                                        rewrite the README round table

options: --work <dir> --records-dir <dir> --corpus <file> --help

tag --dry-run withholds only the tag creation. It still contacts GitHub and
the repository's remote, and it writes to the clone cache (the default branch
ref, and any tagged commit or workflow file the clone lacks). It sends no
mutation and changes no record or corpus file.
`

/**
 * @typedef {object} CommandContext What every command receives.
 * @property {Record<string, unknown>} values The parsed options.
 * @property {string} workDir The directory holding clones.
 * @property {import('./coderabbit-record-store.mjs').CorpusPaths} paths The corpus locations.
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
        const record = fetchVerifiedRound(round, workDir)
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
  if (values.help) {
    process.stdout.write(USAGE)
    return
  }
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
